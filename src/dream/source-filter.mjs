// @ts-check
import {
  experienceBody,
  isWorldExperience,
  worldExperienceRoots,
} from "../memory/world-experience.mjs";
import { chatText } from "../memory/chat-word-mask.mjs";

import { hasRecallNotice } from "../memory/recalls.mjs";
import { reconcileBoardWithdrawals } from "./board-history.mjs";
import { createHash } from "node:crypto";
import { prepared, recallBoundary } from "../core/recall-boundary.mjs";

/** @typedef {keyof typeof SOURCES} Partition */
/** @typedef {Record<Partition, number>} Watermarks */
/** @typedef {{id:string, type:DreamSource["type"], revision?:number,key?:string}} SourceRef */
/** @typedef {{remaining:number, incomplete:boolean, external?:boolean, speaker?:string, testimony?:{id:string,kind:string}, roots:Map<string, SourceRef>}} LineageTrace */
/** @typedef {{id:string, seq:number, revision:number,agent_id:string,connection_id:string,message_id:string, conversation:string, kind:string, direction:string, status:string, origin:string, body:string, title:string, sender_id:string|null, occurred_at:string, updated_at:string, written_at:string, payload:string, metadata:string, value:string, author_id:string, author_kind:string, entry_id:string, encounter_kind:"authored"|"preview"|"full", post_id:string|null, created_at:string}} SourceRow */
/** @typedef {{entryId:string,postId:string}|{unavailable:true}} BoardRestatement */
/** @typedef {{id:string, type:"event"|"diary"|"correction"|"board", scopeId:string, sourceScopes:string[], seq:number, text:string, time:string, observed:boolean, fingerprint:string, revision?:number, direction?:string, kind?:string, senderId?:string|null,speakerAgentId?:string,worldRoots?:string[],board?:{entryId:string,postId:string,title:string,encounter:"authored"|"preview"|"full",author:{kind:string,id:string},restatement?:BoardRestatement}}} DreamSource */

export const allDreamSources = {
  events: Number.MAX_SAFE_INTEGER,
  diaries: Number.MAX_SAFE_INTEGER,
  corrections: Number.MAX_SAFE_INTEGER,
  board: Number.MAX_SAFE_INTEGER,
};

export const SOURCES = Object.freeze({
  events: {
    from: "events r",
    cursor: "r.seq",
    type: /** @type {const} */ ("event"),
  },
  diaries: {
    from: "diary_revisions r JOIN diaries d ON d.id=r.id",
    cursor: "r.rowid",
    type: /** @type {const} */ ("diary"),
  },
  board: {
    from: "world_board_evidence r",
    cursor: "r.seq",
    type: /** @type {const} */ ("board"),
  },
  corrections: {
    from: "memory_corrections r",
    cursor: "r.rowid",
    type: /** @type {const} */ ("correction"),
  },
});
/** @param {Partition} partition */
export function sourceRoleColumn(partition) {
  return partition === "diaries" ? "d.agent_id" : "r.agent_id";
}

export const SOURCE_PARTITIONS = /** @type {Partition[]} */ (
  Object.keys(SOURCES)
);

/** @param {any} runtime */
export function cognitivePartitions(runtime) {
  return runtime.config?.board?.enabled
    ? SOURCE_PARTITIONS
    : SOURCE_PARTITIONS.filter((p) => p !== "board");
}

/** @param {unknown} value */
export function sourceScope(value) {
  if (typeof value !== "string") return "global";
  if (value === "@desktop") return "desktop";
  return /^(group|private):\d+$/.test(value) ? value : "global";
}

/** @param {any} runtime @param {{agentId:string, conversation:string}} ctx @param {Watermarks} limits @param {{skipUnavailableBoard?:boolean}} [options] */
export function dreamSources(
  runtime,
  ctx,
  limits,
  { skipUnavailableBoard = false } = {},
) {
  const memory = runtime.memory.bind(ctx.agentId),
    db = memory.db;
  let boardAvailable = true;
  function refreshEvidence() {
    try {
      reconcileBoardWithdrawals(db);
      boardAvailable = true;
    } catch (error) {
      if (
        !skipUnavailableBoard ||
        !(error instanceof Error) ||
        error.message !== "GAIA_HOST_UNAVAILABLE"
      )
        throw error;
      boardAvailable = false;
    }
  }
  refreshEvidence();
  const boundary = recallBoundary(runtime, ctx, { publicOnly: true });

  /** @param {Partition} partition @param {string} id */
  const get = (partition, id) => {
    if (partition === "board" && !boardAvailable) return;
    const { from, cursor } = SOURCES[partition];
    return /** @type {SourceRow|undefined} */ (
      prepared(
        db,
        `SELECT ${cursor} AS seq,r.* FROM ${from} WHERE ${sourceRoleColumn(partition)}=? AND r.id=?${partition === "diaries" ? " AND r.revision=d.revision" : ""}`,
      ).get(ctx.agentId, id)
    );
  };

  /** @param {string} id */
  const boardRestatement = (id) =>
    prepared(
      db,
      "SELECT source_id FROM world_board_restatements WHERE entry_id=?",
    ).get(id);

  /** @param {string} id @param {number} beforeRevisionRow */
  const diaryBefore = (id, beforeRevisionRow) =>
    /** @type {SourceRow|undefined} */ (
      prepared(
        db,
        `SELECT r.rowid AS seq,r.* FROM ${SOURCES.diaries.from}
        WHERE d.agent_id=? AND r.id=? AND r.rowid<?
        ORDER BY r.rowid DESC LIMIT 1`,
      ).get(ctx.agentId, id, beforeRevisionRow)
    );

  /** @param {string} id @param {number} revision */
  const diaryRevision = (id, revision) =>
    /** @type {SourceRow|undefined} */ (
      prepared(
        db,
        `SELECT r.rowid AS seq,r.* FROM ${SOURCES.diaries.from}
        WHERE d.agent_id=? AND r.id=? AND r.revision=?`,
      ).get(ctx.agentId, id, revision)
    );

  /** @param {Partition} partition @param {SourceRow} row @param {Set<string>} [seen] @param {boolean} [provenanceOnly] @param {LineageTrace} [trace] @returns {DreamSource|null} */
  function project(
    partition,
    row,
    seen = new Set(),
    provenanceOnly = false,
    trace,
  ) {
    if ((!provenanceOnly && row.seq > limits[partition]) || seen.has(row.id))
      return null;
    // Stop collecting lineage at the budget or watermark without skipping the
    // existing authorization checks for the rest of the source graph.
    if (
      trace &&
      (seen.size >= 24 || --trace.remaining < 0 || row.seq > limits[partition])
    ) {
      trace.incomplete = true;
      trace = undefined;
    }
    let isRoot = partition === "board";
    const { id, seq } = row,
      { type } = SOURCES[partition];
    /** @type {Set<string>} */
    const scopes = new Set();
    /** @type {string} */
    let scopeId, text, time;
    let observed = false;
    /** @type {Partial<DreamSource>} */
    let eventFields = {};

    if (partition === "events") {
      const payload = JSON.parse(row.payload);
      if (
        !boundary.allowed({
          id,
          conversation: row.conversation,
          payload,
          evidence: payload.evidence,
          sources: payload.sources,
        })
      )
        return null;
      if (
        memory.recallAnnotation(id).recalled ||
        (row.kind === "message.received" &&
          row.message_id &&
          hasRecallNotice(db, row)) ||
        row.kind === "message.recalled"
      )
        return null;
      scopeId = sourceScope(row.conversation);
      for (const source of [
        payload.app?.source?.conversation,
        ...(payload.sourceScopes ?? []),
        ...(payload.sources ?? []).map(
          (/** @type {{conversation?:string}} */ item) => item.conversation,
        ),
      ])
        scopes.add(sourceScope(source));
      const desktopSpeaker =
        row.conversation === "@desktop" &&
        row.connection_id === "@desktop" &&
        row.sender_id?.startsWith("desktop:agent:");
      const speakerAgentId =
        payload.trustedInput && typeof payload.speakerAgentId === "string"
          ? payload.speakerAgentId
          : desktopSpeaker
            ? row.sender_id?.slice("desktop:agent:".length)
            : undefined;
      const speakerAccount = desktopSpeaker
        ? payload.desktop?.senderQq
        : row.sender_id;
      // Classify only the cited inbound event. A diary, an outgoing assertion or a
      // nested parent cannot acquire firsthand status from its enclosing citation.
      const testimony =
        trace?.testimony?.id === id && !seen.size
          ? trace.testimony.kind
          : undefined;
      const assertion =
        trace?.external &&
        (row.kind === "message.sent" ||
          (row.kind === "message.received" &&
            (testimony === "hearsay" ||
              (speakerAgentId !== undefined &&
                testimony !== "firsthand" &&
                speakerAccount !== trace.speaker))));
      if (assertion && trace) trace.incomplete = true;
      const parents = prepared(
        db,
        "SELECT DISTINCT parent_id FROM dream_event_parents WHERE agent_id=? AND id=?",
      ).all(ctx.agentId, id);
      for (const { parent_id } of parents) {
        const parent = get("events", String(parent_id));
        const source =
          parent &&
          parent.seq < row.seq &&
          project("events", parent, new Set([...seen, id]), true, trace);
        if (!source) return null;
        for (const scope of source.sourceScopes) scopes.add(scope);
      }
      const gardenRoot =
        row.kind === "garden.observation" &&
        row.origin === "garden" &&
        row.conversation === "@garden" &&
        row.direction === "internal" &&
        row.status === "observed" &&
        typeof payload.worldId === "string" &&
        typeof payload.observationKey === "string" &&
        payload.observationKey
          ? `gaia:${payload.worldId}:garden-observation:${payload.observationKey}`
          : undefined;
      const experience = isWorldExperience(row) || Boolean(gardenRoot);
      const worldRoots = gardenRoot
        ? [gardenRoot]
        : experience
          ? worldExperienceRoots(payload)
          : [];
      observed =
        (worldRoots.length > 0 && !payload.via) ||
        (row.kind === "message.received" &&
          row.direction === "in" &&
          row.status === "observed") ||
        (row.kind === "action.confirmed" && row.status === "confirmed");
      if (trace && experience && !parents.length) {
        // A projected bundle contains several possible referents. The model can
        // read it, but cannot use unrelated roots to strengthen an assertion.
        if (worldRoots.length !== 1) trace.incomplete = true;
        for (const key of worldRoots) {
          if (!trace.roots.has(key) && trace.roots.size >= 12)
            trace.incomplete = true;
          else trace.roots.set(key, { id, type, key });
        }
      } else if (trace && !parents.length) {
        isRoot =
          observed ||
          (row.kind === "message.sent" && row.status === "confirmed");
        if (assertion) isRoot = false;
        if (!isRoot) trace.incomplete = true;
      }
      text = chatText(db, experienceBody(row, payload));
      time = row.occurred_at;
      eventFields = {
        direction: row.direction,
        kind: row.kind,
        senderId: row.sender_id,
        ...(speakerAgentId !== undefined && { speakerAgentId }),
        ...(experience && { worldRoots }),
      };
    } else if (partition === "board") {
      if (!runtime.config?.board?.enabled) return null;
      const link = boardRestatement(row.entry_id);
      const original =
        link &&
        /** @type {SourceRow|undefined} */ (
          prepared(
            db,
            `SELECT * FROM world_board_evidence
          WHERE agent_id=? AND entry_id=? AND seq<=?
          ORDER BY (encounter_kind='preview'),seq LIMIT 1`,
          ).get(ctx.agentId, link.source_id, limits.board)
        );
      /** @type {BoardRestatement|undefined} */
      const restatement = link
        ? original && original.seq <= limits.board && original.body.trim()
          ? {
              entryId: original.entry_id,
              postId: original.post_id ?? original.entry_id,
            }
          : { unavailable: true }
        : undefined;
      if (trace && link) {
        isRoot = false;
        // A restatement may have been read before the original. Traverse by
        // explicit ID and role visibility, never by shared thread membership.
        if (
          !restatement ||
          "unavailable" in restatement ||
          !original ||
          !project("board", original, new Set([...seen, id]), true, trace)
        )
          trace.incomplete = true;
      }
      if (
        trace?.external &&
        isRoot &&
        row.author_kind === "agent" &&
        row.author_id === ctx.agentId
      ) {
        isRoot = false;
        trace.incomplete = true;
      }
      scopeId = "global";
      text = row.body;
      time = row.created_at;
      eventFields = {
        kind: row.post_id ? "comment" : "post",
        board: {
          entryId: row.entry_id,
          postId: row.post_id ?? row.entry_id,
          encounter: row.encounter_kind,
          title: row.title,
          author: { kind: row.author_kind, id: row.author_id },
          ...(restatement && { restatement }),
        },
      };
    } else if (partition === "diaries") {
      eventFields = { revision: row.revision };
      const metadata = JSON.parse(row.metadata);
      const conversation =
        typeof metadata.writtenIn === "string"
          ? metadata.writtenIn
          : metadata.writtenIn?.conversation;
      if (
        !boundary.allowed({
          id,
          conversation,
          metadata,
          evidence: metadata.evidence,
          sources: metadata.sources,
        })
      )
        return null;
      const references = metadata.evidence ?? [];
      if (trace && !references.length) trace.incomplete = true;
      for (const evidence of references) {
        if (typeof evidence !== "string") {
          if (trace) trace.incomplete = true;
          continue;
        }
        if (evidence.startsWith("context:")) {
          if (trace) trace.incomplete = true;
          scopes.add(sourceScope(evidence.slice(8)));
          continue;
        }
        const event = get("events", evidence);
        const diary = event ? undefined : diaryBefore(evidence, row.seq);
        const ancestors = new Set([...seen, id]);
        const source = event
          ? project("events", event, ancestors, true, trace)
          : diary && project("diaries", diary, ancestors, true, trace);
        if (!source) return null;
        for (const scope of source.sourceScopes) scopes.add(scope);
      }
      scopeId = sourceScope(conversation);
      text = `${row.title}\n${row.body}`;
      time = row.updated_at || row.written_at;
    } else {
      // The source attests the correction. Targets only identify previous
      // records to review, so their content does not establish lineage.
      if (trace) trace.incomplete = true;
      const value = JSON.parse(row.value);
      if (value.supersededBy) return null;
      const source = get("events", value.sourceId);
      const supporting =
        source &&
        project("events", source, new Set([...seen, id]), false, trace);
      if (
        !supporting ||
        !boundary.allowed({
          ...value,
          id,
          conversation: value.sourceConversation,
          evidence: [value.sourceId],
        })
      )
        return null;
      for (const target of value.targets ?? []) {
        let record;
        try {
          record = memory.corrections.record(target.type, target.id);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "RECORD_NOT_FOUND")
            throw error;
          return null;
        }
        if (!boundary.allowed(record)) return null;
        scopes.add(
          sourceScope(
            record.conversation ??
              record.writtenIn?.conversation ??
              record.writtenIn,
          ),
        );
        if (target.type === "event" || target.type === "diary") {
          const targetPartition =
            target.type === "event" ? "events" : "diaries";
          const targetRow =
            targetPartition === "diaries" && target.revision > 0
              ? diaryRevision(target.id, target.revision)
              : get(targetPartition, target.id);
          const targetSource =
            targetRow && project(targetPartition, targetRow, seen, true);
          if (!targetSource) return null;
          for (const scope of targetSource.sourceScopes) scopes.add(scope);
        } else {
          const provenance = target.provenance;
          if (!provenance || provenance.unresolved) return null;
          for (const scope of provenance.scopes) scopes.add(sourceScope(scope));
          for (const ref of provenance.refs) {
            if (ref.id.startsWith("context:")) {
              scopes.add(sourceScope(ref.id.slice(8)));
              continue;
            }
            const event = get("events", ref.id);
            const diary = event
              ? undefined
              : ref.revision
                ? diaryRevision(ref.id, ref.revision)
                : get("diaries", ref.id);
            const ancestors = new Set([...seen, id]);
            const parent = event
              ? project("events", event, ancestors, true)
              : diary && project("diaries", diary, ancestors, true);
            if (!parent) return null;
            for (const scope of parent.sourceScopes) scopes.add(scope);
          }
        }
      }
      for (const scope of supporting.sourceScopes) scopes.add(scope);
      scopeId = supporting.scopeId;
      text = `旧认识：${value.oldBelief}\n更正：${value.current}`;
      time = value.createdAt;
    }
    if (!text.trim() && !provenanceOnly) return null;
    if (trace && isRoot) {
      const key = partition === "board" ? row.entry_id : id;
      if (!text.trim() || (!trace.roots.has(key) && trace.roots.size >= 12))
        trace.incomplete = true;
      else trace.roots.set(key, { id, type, ...(id !== key && { key }) });
    }
    scopes.add(scopeId);
    const sourceScopes = [...scopes]
      .filter((scope) => scope !== "global")
      .sort();
    const restatement = eventFields.board?.restatement;
    return {
      id,
      seq,
      type,
      scopeId,
      sourceScopes,
      text,
      time,
      observed,
      fingerprint: createHash("sha256")
        .update(
          JSON.stringify([
            row,
            sourceScopes,
            ...(restatement ? [restatement] : []),
          ]),
        )
        .digest("hex"),
      ...eventFields,
    };
  }

  /** @param {string} id @param {number} [revision] @param {LineageTrace} [trace] */
  function read(id, revision, trace) {
    if (revision !== undefined) {
      const row = diaryRevision(id, revision);
      return row && project("diaries", row, undefined, false, trace);
    }
    for (const partition of SOURCE_PARTITIONS) {
      const row = get(partition, id);
      if (row) return project(partition, row, undefined, false, trace);
    }
    return undefined;
  }

  return {
    /** @param {string} id @param {number} [revision] */
    read(id, revision) {
      refreshEvidence();
      return read(id, revision);
    },
    /** @param {string} id @param {number} [revision] @param {string} [kind] */
    readLineage(id, revision, external = false, speaker = "", kind) {
      refreshEvidence();
      /** @type {LineageTrace} */
      const trace = {
        remaining: 96,
        incomplete: false,
        external,
        speaker,
        ...(kind && { testimony: { id, kind } }),
        roots: new Map(),
      };
      const source = read(id, revision, trace);
      if (!source) return null;
      return {
        source,
        roots: [...trace.roots.values()],
        incomplete: trace.incomplete,
      };
    },
    /** @param {Partition} partition @param {number} after @param {number} limit @param {string} [needle] */
    *scan(partition, after, limit, needle) {
      refreshEvidence();
      if (partition === "board" && !boardAvailable) return;
      const { from, cursor } = SOURCES[partition];
      const rows =
        /** @type {Iterable<SourceRow & {revision:number,latest_revision:number}>} */ (
          prepared(
            db,
            `SELECT ${cursor} AS seq,r.*,${partition === "diaries" ? "d.revision" : "0"} AS latest_revision
        FROM ${from} WHERE ${sourceRoleColumn(partition)}=? AND ${cursor}>? AND ${cursor}<=? ORDER BY ${cursor} LIMIT ?`,
          ).iterate(ctx.agentId, after, limits[partition], limit)
        );
      for (const { latest_revision, ...row } of rows) {
        if (needle === undefined && partition === "corrections") {
          const value = JSON.parse(row.value);
          const source = get("events", value.sourceId);
          // This correction becomes eligible in a later batch with its cited event.
          if (!value.supersededBy && source && source.seq > limits.events)
            break;
        }
        const match =
          !needle ||
          (partition === "events"
            ? row.body
            : partition === "diaries" || partition === "board"
              ? `${row.title}\n${row.body}`
              : row.value
          )
            .toLowerCase()
            .includes(needle);
        yield {
          seq: row.seq,
          item:
            !match ||
            (partition === "diaries" && row.revision !== latest_revision)
              ? null
              : project(partition, row),
        };
      }
    },
  };
}

/** @param {string} id @param {number} [revision] */
export function dreamEvidenceId(id, revision) {
  return revision ? `diary-revision:${revision}:${id}` : id;
}

/** @param {ReturnType<typeof dreamSources>["read"]} read @param {string} id */
export function readDreamEvidence(read, id) {
  const match = /^diary-revision:([1-9]\d*):(.+)$/.exec(id);
  if (!match) return read(id);
  const revision = Number(match[1]);
  return Number.isSafeInteger(revision) ? read(match[2], revision) : undefined;
}

/** @param {{privateRead:Set<string>,fingerprints:Map<string,string>}} ctx @param {DreamSource[]} records @param {boolean} [pinned] */
export function recordDreamSources(ctx, records, pinned = false) {
  for (const item of records) {
    // An explicit historical read cannot replace the receipt for a bare, current ID.
    const keys = new Set([dreamEvidenceId(item.id, item.revision)]);
    if (!pinned) keys.add(item.id);
    for (const key of keys) {
      ctx.privateRead.add(key);
      ctx.fingerprints.set(key, item.fingerprint);
    }
  }
}

/** @param {DreamSource} source @param {number} [maxChars] */
export function visibleSource(source, maxChars = 1600) {
  const {
    id,
    type,
    revision,
    scopeId,
    sourceScopes,
    text,
    time,
    direction,
    kind,
    senderId,
    speakerAgentId,
    board,
  } = source;
  return {
    id,
    type,
    revision,
    ...(revision && { evidenceId: dreamEvidenceId(id, revision) }),
    scopeId,
    sourceScopes,
    time,
    direction,
    kind,
    senderId,
    ...(speakerAgentId && { speakerAgentId }),
    ...(board && { board }),
    text: text.slice(0, maxChars),
    truncated: text.length > maxChars,
  };
}
