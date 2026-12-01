// @ts-check
import { randomUUID } from "node:crypto";
import { referenceNamespaceSql } from "../memory/message-ids.mjs";
import { prepared } from "../core/recall-boundary.mjs";

/** @type {WeakMap<object,{epoch:unknown,refs:Set<string>}>} */
const receipts = new WeakMap();

/** @param {{inputEpoch?:unknown}} ctx @param {string[]} references */
export function receiveCognitions(ctx, references) {
  let receipt = receipts.get(ctx);
  if (!receipt || receipt.epoch !== ctx.inputEpoch) {
    receipt = { epoch: ctx.inputEpoch, refs: new Set() };
    receipts.set(ctx, receipt);
  }
  for (const ref of references)
    if (ref.startsWith("cognition:")) receipt.refs.add(ref);
}

/** @param {any} ctx */
export function contextCognitions(ctx) {
  const receipt = receipts.get(ctx);
  return receipt && receipt.epoch === ctx.inputEpoch ? [...receipt.refs] : [];
}

/**
 * The caller owns the diary or delivery reservation transaction. Persist only
 * IDs of delivered versions, including historical reads, never their text.
 * @param {any} memory @param {string[]} refs @param {string} kind
 * @param {string} id @param {number} revision
 */
export function recordCognitionContext(memory, refs, kind, id, revision) {
  for (const ref of refs) {
    const [, key, version] = ref.split(":");
    prepared(
      memory.db,
      `INSERT OR IGNORE INTO cognition_influences
      SELECT agent_id,cognition_id,version,?,?,? FROM cognition_revisions
      WHERE agent_id=? AND cognition_id=? AND version=? AND after_json!='null'`,
    ).run(kind, id, revision, memory.agentId, key, Number(version));
  }
}

/** @typedef {import("./store.mjs").Cognition} Cognition */
/** @typedef {ReturnType<typeof import("./source-filter.mjs").dreamSources>} Reader */
/** @typedef {[string,string,string,number]} AnchorKey */
/** @typedef {{stage:"summary",scope:string}|{stage:"before"|"context"|"direct"|"response"|"done",key:AnchorKey,seq:number}} Position */
const scanLimit = 64;
const batch = scanLimit + 1;

/** @param {any} memory @param {Cognition} row @param {Reader} reader @param {Position|null} start @param {boolean} [exact] */
function* influenceCandidates(memory, row, reader, start, exact = false) {
  const db = memory.db;
  if (!start || start.stage === "summary") {
    const summaries = prepared(
      db,
      `SELECT scope_id FROM awakening_contexts WHERE agent_id=? AND scope_id>? AND EXISTS
      (SELECT 1 FROM json_each(source_refs_json) WHERE json_extract(value,'$.id')=? AND json_extract(value,'$.version')=?)
      ORDER BY scope_id LIMIT ?`,
    ).all(memory.agentId, start?.scope ?? "", row.id, row.version, batch);
    for (const entry of summaries) {
      const id = String(entry.scope_id);
      yield {
        item: { relation: "direct", type: "awakening", id },
        position: /** @type {Position} */ ({ stage: "summary", scope: id }),
      };
    }
  }
  const previous = start && start.stage !== "summary" ? start : null;
  // Resume inside the last parent by stable record keys, even if its visibility has changed.
  const edges = prepared(
    db,
    `SELECT edge.record_type,edge.record_id,edge.record_revision,e.id AS event_id,
      coalesce(r.written_at,d.created_at) AS time FROM cognition_influences edge
    LEFT JOIN diary_revisions r ON edge.record_type='diary' AND r.id=edge.record_id AND r.revision=edge.record_revision
    LEFT JOIN deliveries d ON edge.record_type='delivery' AND d.agent_id=edge.agent_id AND d.request_id=edge.record_id AND d.status='sent'
    LEFT JOIN events e ON e.agent_id=d.agent_id AND e.dedupe='send:'||d.request_id||':sent'
      AND e.conversation=d.conversation AND e.status='confirmed'
    WHERE edge.agent_id=? AND edge.cognition_id=? AND edge.cognition_version=? AND (r.id IS NOT NULL OR e.id IS NOT NULL)
      ${previous ? `AND (coalesce(r.written_at,d.created_at),edge.record_type,edge.record_id,edge.record_revision) ${exact ? "=" : "<="} (?,?,?,?)` : ""}
    ORDER BY time DESC,edge.record_type DESC,edge.record_id DESC,edge.record_revision DESC LIMIT ?`,
  ).all(
    memory.agentId,
    row.id,
    row.version,
    ...(previous?.key ?? []),
    exact ? 1 : batch + 1,
  );
  for (const edge of edges) {
    const key = /** @type {AnchorKey} */ ([
      String(edge.time),
      String(edge.record_type),
      String(edge.record_id),
      Number(edge.record_revision),
    ]);
    const resume =
      previous && key.every((v, i) => v === previous.key[i]) ? previous : null;
    if (resume?.stage === "done") continue;
    const source =
      edge.record_type === "diary"
        ? reader.read(key[2], key[3])
        : reader.read(String(edge.event_id));
    if (!source) {
      yield {
        item: null,
        position: /** @type {Position} */ ({ stage: "done", key, seq: 0 }),
      };
      continue;
    }
    const { id, type, revision } = source;
    if (!resume || resume.stage === "before")
      yield {
        item: { relation: "context", id, type, ...(revision && { revision }) },
        position: /** @type {Position} */ ({ stage: "context", key, seq: 0 }),
      };
    if (resume?.stage !== "response") {
      const derived = prepared(
        db,
        `SELECT r.id,r.revision,r.seq FROM diary_revisions r JOIN diaries d ON d.id=r.id
        WHERE d.agent_id=? AND r.seq${exact ? "=" : "<"}? AND EXISTS(SELECT 1 FROM json_each(r.metadata,'$.evidence') WHERE value=?)
        AND (?=0 OR (SELECT p.revision FROM diary_revisions p WHERE p.id=? AND p.seq<r.seq ORDER BY p.seq DESC LIMIT 1)=?)
        ORDER BY r.seq DESC LIMIT ?`,
      ).all(
        memory.agentId,
        resume?.stage === "direct" ? resume.seq : Number.MAX_SAFE_INTEGER,
        id,
        revision ?? 0,
        id,
        revision ?? 0,
        batch,
      );
      for (const entry of derived) {
        const child = reader.read(String(entry.id), Number(entry.revision));
        yield {
          item: child
            ? {
                relation: "direct",
                via: id,
                id: child.id,
                type: "diary",
                revision: child.revision,
              }
            : null,
          position: /** @type {Position} */ ({
            stage: "direct",
            key,
            seq: Number(entry.seq),
          }),
        };
      }
    }
    if (type !== "event" || (exact && resume?.stage === "direct")) continue;
    const replies = prepared(
      db,
      `SELECT DISTINCT e.id,e.seq FROM message_identities anchor
      JOIN event_links link ON link.agent_id=anchor.agent_id AND link.connection_id=anchor.connection_id
        AND link.conversation=anchor.conversation AND link.target_message_id=anchor.message_id
      JOIN events e ON e.seq=link.source_seq
      WHERE anchor.agent_id=? AND anchor.event_id=? AND e.seq${exact ? "=" : ">"}? AND link.relation='explicit-reply'
        AND e.kind IN ('message.received','message.sent') AND e.id<>anchor.event_id AND
        (${referenceNamespaceSql("e")} IS NULL OR ${referenceNamespaceSql("e")}=anchor.namespace)
        AND NOT EXISTS(SELECT 1 FROM message_identities other WHERE other.agent_id=anchor.agent_id
          AND other.connection_id=anchor.connection_id AND other.conversation=anchor.conversation
          AND other.message_id=anchor.message_id AND other.event_id<>anchor.event_id
          AND (${referenceNamespaceSql("e")} IS NULL OR other.namespace=anchor.namespace))
      ORDER BY e.seq LIMIT ?`,
    ).all(
      memory.agentId,
      id,
      resume?.stage === "response" ? resume.seq : 0,
      batch,
    );
    for (const reply of replies) {
      yield {
        item: reader.read(String(reply.id))
          ? {
              relation: "response",
              via: id,
              id: String(reply.id),
              type: "event",
            }
          : null,
        position: /** @type {Position} */ ({
          stage: "response",
          key,
          seq: Number(reply.seq),
        }),
      };
    }
  }
}

/** A legacy revisions response includes a bounded preview. The history endpoint continues the same traversal.
 * @param {any} memory @param {Cognition} row @param {Reader} reader */
export function cognitionInfluences(memory, row, reader) {
  const items = [];
  let scanned = 0;
  for (const candidate of influenceCandidates(memory, row, reader, null)) {
    if (candidate.item) items.push(candidate.item);
    if (++scanned === scanLimit || items.length === 20) break;
  }
  return items;
}

/** @typedef {{binding:string,after:Position|null,positions:Position[],pending:boolean,ended:boolean,failed:boolean}} Page */
/** @type {WeakMap<object, Map<string,Page>>} */
const pages = new WeakMap();

/** Seek directly to a visible result selected by an earlier slice, including its upstream revision.
 * @param {any} memory @param {Cognition} row @param {Reader} reader @param {Position} point */
function currentInfluence(memory, row, reader, point) {
  if (point.stage === "summary") {
    const summary = prepared(
      memory.db,
      `SELECT 1 FROM awakening_contexts WHERE agent_id=? AND scope_id=? AND EXISTS
      (SELECT 1 FROM json_each(source_refs_json) WHERE json_extract(value,'$.id')=? AND json_extract(value,'$.version')=?)`,
    ).get(memory.agentId, point.scope, row.id, row.version);
    return summary
      ? { relation: "direct", type: "awakening", id: point.scope }
      : null;
  }
  const anchor =
    point.stage === "context"
      ? { ...point, stage: /** @type {const} */ ("before") }
      : point;
  const { value } = influenceCandidates(
    memory,
    row,
    reader,
    anchor,
    true,
  ).next();
  return value?.position.stage === point.stage ? value.item : null;
}

/** @param {any} memory @param {Cognition} row @param {()=>Reader} openReader @param {number} limit @param {string} [cursor] */
export function influencePage(memory, row, openReader, limit, cursor) {
  const db = memory.db;
  const saved = pages.get(db) ?? new Map();
  pages.set(db, saved);
  const binding = JSON.stringify([memory.agentId, row.id, row.version, limit]);
  const bookmark = (/** @type {Position|null} */ after) => {
    const token = randomUUID();
    if (saved.size >= 256) saved.delete(saved.keys().next().value);
    saved.set(token, {
      binding,
      after,
      positions: [],
      pending: false,
      ended: false,
      failed: false,
    });
    return token;
  };
  const token = cursor ?? bookmark(null);
  const page = /** @type {Page|undefined} */ (saved.get(token));
  if (!page || page.binding !== binding || page.failed)
    throw Error("INVALID_CURSOR");
  const reader = openReader();
  const items = [];
  // A completed page can be retried after a withdrawal. Recheck both ends before delivery.
  page.positions = page.positions.filter((point) => {
    const item = currentInfluence(memory, row, reader, point);
    if (item) items.push(item);
    return !!item;
  });
  if (!page.pending && !page.ended && items.length <= limit) {
    const advance = (/** @type {Reader} */ current) => {
      if (saved.get(token) !== page) return;
      const deadline = performance.now() + 12;
      let scanned = 0;
      for (const candidate of influenceCandidates(
        memory,
        row,
        current,
        page.after,
      )) {
        page.after = candidate.position;
        if (candidate.item) page.positions.push(candidate.position);
        if (page.positions.length > limit) {
          page.pending = false;
          return;
        }
        if (++scanned >= scanLimit || performance.now() >= deadline) {
          page.pending = true;
          setImmediate(() => {
            try {
              advance(openReader());
            } catch {
              page.pending = false;
              page.failed = true;
            }
          });
          return;
        }
      }
      page.pending = false;
      page.ended = true;
    };
    const prior = page.positions.length;
    advance(reader);
    for (const point of page.positions.slice(prior)) {
      const item = currentInfluence(memory, row, reader, point);
      if (item) items.push(item);
    }
  }
  if (page.pending) return { pending: token };
  return {
    items: items.slice(0, limit),
    nextCursor:
      items.length > limit ? bookmark(page.positions[limit - 1]) : null,
  };
}
