// @ts-check
import { interactionEvents } from "./closeness.mjs";
import {
  DESKTOP_CONVERSATION,
  desktopInputCommitted,
  isGroupConversation,
} from "../home/desktop-archive.mjs";
import {
  isWorldExperience,
  worldExperienceRoots,
} from "../memory/world-experience.mjs";
import { spokenArchiveKey, WORLD } from "./world-scope.mjs";
import { personalContribution } from "../gaia/contributors.mjs";
import {
  administratorSpeechQq,
  residentPublication,
} from "../gaia/resident-signals.mjs";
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

/** @typedef {{agentId?:string,generation?:string,personId:string}} Contact */

/** @param {any} runtime @param {any} source */
export function administratorSpeaker(runtime, source) {
  const qq = runtime.config.desktopHome?.administratorQq;
  if (!qq || !source.speaker?.administrator) return;
  try {
    if (
      runtime.gaia.readHistory((/** @type {any} */ db) =>
        administratorSpeechQq(db, source.eventSeq),
      ) === qq
    )
      return qq;
  } catch {
    // An unavailable receipt leaves the utterance intact, without a QQ link.
  }
}

/** @param {any} runtime @param {string} kind @param {any} source @param {Contact} peer */
export function worldSpeechWith(runtime, kind, source, peer) {
  if (kind === "gaia.heard" && source.speaker?.administrator)
    return administratorSpeaker(runtime, source) === peer.personId;
  if (!peer.agentId) return false;
  const matches = (/** @type {any} */ ref) =>
    ref?.agentId === peer.agentId && ref.generation === peer.generation;
  return kind === "gaia.heard"
    ? matches(source.speaker)
    : Array.isArray(source.listeners) && source.listeners.some(matches);
}

// Sequence proximity cannot tell which turn spoke, or whom it addressed.
/** @param {any} runtime @param {any} memory @param {any} heard @param {(row:any)=>boolean} allowed */
function sameTurnSpeech(runtime, memory, heard, allowed) {
  if (!heard.turnId || !heard.speaker?.administrator) return;
  try {
    const turn = memory.identity.get("model_turns", heard.turnId);
    const speech = turn.worldSpeech;
    if (
      turn.conversation !== WORLD ||
      speech?.worldId !== heard.worldId ||
      speech.eventSeq <= heard.eventSeq ||
      speech.at < heard.wallMs
    )
      return;
    const publication = runtime.gaia.readHistory((/** @type {any} */ db) =>
      residentPublication(db, memory.agentId, {
        worldId: heard.worldId,
        generation: heard.generation,
        eventSeq: speech.eventSeq,
      }),
    );
    if (
      publication?.turnId !== heard.turnId ||
      publication.text !== speech.text ||
      publication.source.wallMs !== speech.at ||
      publication.source.placeId !== heard.placeId
    )
      return;
    const row = memory.db
      .prepare(
        "SELECT id,payload FROM events WHERE agent_id=? AND kind='gaia.spoke' AND dedupe=?",
      )
      .get(memory.agentId, spokenArchiveKey(publication.source));
    const payload = row && JSON.parse(row.payload);
    if (
      payload?.eventSeq === speech.eventSeq &&
      allowed({ id: row.id, payload })
    )
      return { id: row.id, eventSeq: speech.eventSeq };
  } catch {
    // Missing transcript or archive: the heard question stands on its own.
  }
}

/** @param {import("../gaia/contributors.mjs").Attribution} source @param {Contact} peer */
function includesPeer(source, peer) {
  const matches = (/** @type {any} */ ref) =>
    !!peer.agentId &&
    ref?.agentId === peer.agentId &&
    ref.generation === peer.generation;
  return (
    matches(source.counterpart) ||
    (Array.isArray(source.coActors) && source.coActors.some(matches))
  );
}

// Walk the personal time window once, even when several people in the chat
// took part in the same event. A cached participant only narrows the search.
/** @param {any} runtime @param {any} ctx @param {any} memory
 * @param {Contact[]} peers
 * @param {{since:number,now:number,allowed:(row:any)=>boolean,evidence:Map<string,string[]>,shown:Record<string,string>}} options */
export function worldContacts(
  runtime,
  ctx,
  memory,
  peers,
  { since, now, allowed, evidence, shown },
) {
  const found = new Map();
  if (!peers.length) return found;
  const displayed = new Set([...evidence.values()].flat());
  const from = new Date(since).toISOString(),
    to = new Date(now).toISOString();
  const rows = memory.db
    .prepare(
      `
    SELECT id,seq,kind,conversation,origin,direction,status,payload,occurred_at AS at FROM events
      WHERE agent_id=? AND conversation='@world' AND origin='gaia'
      AND ((kind='gaia.heard' AND direction='in' AND sender_id IN (SELECT value FROM json_each(?)))
        OR (kind='gaia.spoke' AND direction='out' AND sender_id=agent_id))
      AND occurred_at BETWEEN ? AND ? AND json_valid(payload)
    UNION ALL
    SELECT id,seq,kind,conversation,origin,direction,status,payload,observed_at AS at FROM events
      WHERE agent_id=? AND conversation='@gaia' AND kind='gaia.experience' AND observed_at BETWEEN ? AND ?
      AND CASE WHEN json_valid(payload) THEN json_type(payload,'$.coActors')='array'
          OR json_type(payload,'$.counterpart')='object' END
    ORDER BY at DESC,seq DESC`,
    )
    .iterate(
      ctx.agentId,
      JSON.stringify(peers.map((p) => p.agentId ?? "@administrator")),
      from,
      to,
      ctx.agentId,
      from,
      to,
    );
  const read =
    !ctx.allowedTools || ctx.allowedTools.includes("memory_read")
      ? { tool: "memory_read" }
      : {};
  for (const row of rows) {
    const payload = JSON.parse(row.payload);
    if (!payload || typeof payload !== "object") continue;
    const speech = row.conversation === WORLD;
    if (
      speech ? payload.wallMs !== Date.parse(row.at) : !isWorldExperience(row)
    )
      continue;
    let matches = peers.filter(
      (peer) =>
        !found.has(peer.personId) &&
        (speech
          ? worldSpeechWith(runtime, row.kind, payload, peer)
          : includesPeer(payload, peer)),
    );
    if (!matches.length || !allowed({ ...row, payload })) continue;
    let detail;
    const alsoSpoke =
      row.kind === "gaia.heard"
        ? sameTurnSpeech(runtime, memory, payload, allowed)
        : undefined;
    if (speech) {
      detail = {
        kind: row.kind,
        placeId: payload.placeId,
        ...(alsoSpoke && { alsoSpoke: { ...read, id: alsoSpoke.id } }),
        ...(ctx.allowedTools?.includes("world_dialogue_read") && {
          dialogue: {
            tool: "world_dialogue_read",
            placeId: payload.placeId,
            beforeSeq: (alsoSpoke?.eventSeq ?? payload.eventSeq) + 1,
          },
        }),
      };
    } else {
      const link = personalContribution(
        runtime,
        ctx.agentId,
        payload.worldId,
        payload,
      );
      if (
        !link ||
        link.attribution.workId !== payload.workId ||
        link.attribution.counterpart?.role !== payload.counterpart?.role
      )
        continue;
      matches = matches.filter((peer) => includesPeer(link.attribution, peer));
      detail = {
        kind: link.kind,
        ...(link.placeId && { placeId: link.placeId }),
        note: link.note,
      };
    }
    for (const { personId } of matches) {
      // Seeing a shared memory with one contributor doesn't identify the rest.
      const visible = evidence.get(personId) ?? [];
      const covered =
        ((speech ? displayed.has(row.id) : visible.includes(row.id)) &&
          (!alsoSpoke || displayed.has(alsoSpoke.id))) ||
        (!speech &&
          sameRoot(
            memory,
            payload,
            payload.openingSeq && shown[personId]
              ? [...visible, shown[personId]]
              : visible,
          ));
      found.set(personId, {
        seq: row.seq,
        at: Date.parse(row.at),
        covered,
        item: {
          personId,
          where: row.conversation,
          lastAt: row.at,
          continuation: { ...read, id: row.id },
          ...detail,
        },
      });
    }
    if (found.size === peers.length) break;
  }
  return found;
}
