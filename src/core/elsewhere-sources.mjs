// @ts-check
import { interactionEvents } from "./closeness.mjs";
import {
  DESKTOP_CONVERSATION,
  desktopInputCommitted,
  isGroupConversation,
} from "../home/desktop-archive.mjs";
import {
  isWorldExperience,
  shelfPartner,
  societyFact,
  worldExperienceRoots,
} from "../memory/world-experience.mjs";
import { WORLD } from "./world-scope.mjs";
import { messageWithdrawal } from "../memory/recalls.mjs";

/** @param {any} memory @param {string} personId @param {string} conversation
 * @param {{now:number,since:number,accountId:string,groupsOnly?:boolean,allowed:(row:any)=>boolean}} options */
export function recentChats(
  memory,
  personId,
  conversation,
  { now, since, accountId, groupsOnly, allowed },
) {
  return interactionEvents(memory, personId, now, accountId, {
    since,
    allowed: (row) =>
      row.conversation !== conversation &&
      (conversation !== WORLD ||
        (row.conversation !== DESKTOP_CONVERSATION &&
          !messageWithdrawal(memory.db, row))) &&
      (!groupsOnly || isGroupConversation(row.conversation)) &&
      allowed(row) &&
      (row.direction !== "in" ||
        (row.conversation === DESKTOP_CONVERSATION
          ? desktopInputCommitted(memory, row)
          : row.seq <= (memory.state(row.conversation).readThroughSeq || 0))),
  });
}

/** Compare real times, with the personal archive sequence as the tie breaker.
 * @param {any} memory @param {string|undefined} previousId
 * @param {{seq:number,at:number}} latest */
export function newerContact(memory, previousId, latest) {
  if (!previousId) return true;
  const previous = memory.db
    .prepare(
      `SELECT seq,CASE WHEN kind='gaia.experience' THEN observed_at ELSE occurred_at END AS at
    FROM events WHERE agent_id=? AND id=?`,
    )
    .get(memory.agentId, previousId);
  return (
    !previous ||
    latest.at > Date.parse(previous.at) ||
    (latest.at === Date.parse(previous.at) && latest.seq > previous.seq)
  );
}

/** A proposal and its completed shelf can have different personal record IDs.
 * @param {any} memory @param {any} source @param {string[]} evidence */
function sameRoot(memory, source, evidence) {
  if (!evidence.length) return false;
  const roots = worldExperienceRoots(source);
  if (!roots.length) return false;
  const rows = memory.db
    .prepare(
      `SELECT payload FROM events WHERE agent_id=? AND kind='gaia.experience'
    AND id IN (SELECT value FROM json_each(?))`,
    )
    .all(memory.agentId, JSON.stringify(evidence));
  return rows.some((/** @type {any} */ row) =>
    worldExperienceRoots(JSON.parse(row.payload)).some((root) =>
      roots.includes(root),
    ),
  );
}

/** @param {any} runtime @param {any} ctx @param {any} memory
 * @param {{agentId:string,generation:string,personId:string}} peer
 * @param {{since:number,now:number,allowed:(row:any)=>boolean,evidence:string[]}} options */
export function worldContact(
  runtime,
  ctx,
  memory,
  peer,
  { since, now, allowed, evidence },
) {
  const from = new Date(since).toISOString(),
    to = new Date(now).toISOString();
  const rows = memory.db
    .prepare(
      `
    SELECT id,seq,kind,conversation,origin,direction,status,payload,occurred_at AS at FROM events
      WHERE agent_id=? AND conversation='@world' AND origin='gaia'
      AND ((kind='gaia.heard' AND direction='in' AND sender_id=?)
        OR (kind='gaia.spoke' AND direction='out' AND sender_id=agent_id))
      AND occurred_at BETWEEN ? AND ? AND json_valid(payload)
    UNION ALL
    SELECT id,seq,kind,conversation,origin,direction,status,payload,observed_at AS at FROM events
      WHERE agent_id=? AND conversation='@gaia' AND kind='gaia.experience' AND observed_at BETWEEN ? AND ?
      AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$.coActors[0].agentId') END=?
    ORDER BY at DESC,seq DESC`,
    )
    .iterate(
      ctx.agentId,
      peer.agentId,
      from,
      to,
      ctx.agentId,
      from,
      to,
      peer.agentId,
    );
  const matches = (/** @type {any} */ ref) =>
    ref?.agentId === peer.agentId && ref.generation === peer.generation;
  for (const row of rows) {
    const payload = JSON.parse(row.payload);
    if (!payload || typeof payload !== "object") continue;
    const speech = row.conversation === WORLD;
    if (speech) {
      // The recall boundary verifies the original text and frozen audience.
      if (
        payload.wallMs !== Date.parse(row.at) ||
        (row.kind === "gaia.heard"
          ? !matches(payload.speaker)
          : !Array.isArray(payload.listeners) ||
            !payload.listeners.some(matches))
      )
        continue;
    } else {
      if (
        !isWorldExperience(row) ||
        !Array.isArray(payload.coActors) ||
        payload.coActors.length !== 1 ||
        !matches(payload.coActors[0])
      )
        continue;
      const fact = societyFact(payload.societyFact);
      if (
        !fact ||
        payload.eventSeq !== fact.seq ||
        !matches(shelfPartner(runtime, ctx.agentId, payload.worldId, fact))
      )
        continue;
    }
    if (!allowed({ ...row, payload })) continue;
    return {
      seq: row.seq,
      at: Date.parse(row.at),
      covered:
        evidence.includes(row.id) ||
        (!speech && sameRoot(memory, payload, evidence)),
      item: {
        personId: peer.personId,
        where: row.conversation,
        lastAt: row.at,
        continuation: {
          ...((!ctx.allowedTools ||
            ctx.allowedTools.includes("memory_read")) && {
            tool: "memory_read",
          }),
          id: row.id,
        },
        ...(speech
          ? {
              kind: row.kind,
              placeId: payload.placeId,
              ...(ctx.allowedTools?.includes("world_dialogue_read") && {
                dialogue: {
                  tool: "world_dialogue_read",
                  placeId: payload.placeId,
                  beforeSeq: payload.eventSeq + 1,
                },
              }),
            }
          : {
              kind: "creation.shelf.built",
              placeId: "garden",
              note: "你得知花园公共展架已经建好。你和这位同伴一起出了木料。",
            }),
      },
    };
  }
}
