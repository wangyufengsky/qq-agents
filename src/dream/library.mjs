// @ts-check
import { SUBJECT } from "../core/conversation-names.mjs";
import { WORLD } from "../core/world-scope.mjs";
import { receiveCognitions } from "./influence.mjs";
import { prepared, recallBoundary } from "../core/recall-boundary.mjs";
import {
  allDreamSources,
  dreamSources,
  sourceScope,
} from "./source-filter.mjs";
import { cognitionEvidenceLineage } from "./lineage.mjs";
import { storedEvidence, visibleCognitionEvidence } from "./store.mjs";
import { dreamFictionLabel } from "./story.mjs";

/** @param {string} id */
export const isDreamReference = (id) => /^(?:cognition|story):/.test(id);

/** @param {any} runtime @param {any} ctx @param {{id:string}[]} entries */
export function rememberChatDreams(runtime, ctx, entries) {
  const cognitions = entries.filter((entry) =>
    entry.id.startsWith("cognition:"),
  );
  if (!cognitions.length) return;
  receiveCognitions(
    ctx,
    cognitions.map((entry) => entry.id),
  );
  const memory = runtime.memory.bind(ctx.agentId),
    state = memory.state(ctx.conversation);
  const shown = { ...state.cognitionsShown };
  for (const entry of cognitions) {
    const [, id, version] = entry.id.split(":");
    shown[id] = Math.max(shown[id] ?? 0, Number(version));
  }
  memory.setState(ctx.conversation, { ...state, cognitionsShown: shown });
}

// Source scopes describe evidence. A resident visiting the world still
// has their own library, but a delegated lookup gets no new scope.
/** @param {any} ctx @param {string} scope */
function canReadLibrary(ctx, scope) {
  return (
    scope !== "global" ||
    ctx.conversation === SUBJECT ||
    (ctx.conversation === WORLD && ctx.runtimeKind !== "functional-agent")
  );
}

/** @param {any} runtime @param {any} ctx @param {string} id @param {{lineageOffset?:number}} [options] */
export function readChatDream(runtime, ctx, id, { lineageOffset } = {}) {
  const role = runtime.agent(ctx.agentId);
  const scope = sourceScope(ctx.conversation);
  if (!role.dream?.enabled || !canReadLibrary(ctx, scope)) return null;
  // Delegated recall has a narrower assignment than the role that requested it.
  const assignedScope = ctx.runtimeKind === "functional-agent" ? scope : null;
  const db = runtime.memory.db;
  const [kind, key, version] = id.split(":");
  if (!key) return null;
  if (kind === "story" && role.dream.imaginative?.enabled) {
    const row = prepared(
      db,
      "SELECT title,narrative,reflection,themes_json,created_at FROM imaginative_dreams WHERE agent_id=? AND dream_id=? AND fictional=1",
    ).get(role.id, key);
    if (!row || id !== "story:" + key) return null;
    return {
      id,
      kind,
      fictional: true,
      label: dreamFictionLabel,
      title: String(row.title),
      body: String(row.narrative),
      reflection: String(row.reflection),
      themes: JSON.parse(String(row.themes_json)),
      time: String(row.created_at),
      evidenceIds: [],
    };
  }
  if (kind !== "cognition" || !role.dream.cognitive?.enabled) return null;
  if (
    !Number.isSafeInteger(Number(version)) ||
    id !== `cognition:${key}:${Number(version)}`
  )
    return null;
  // The dialogue and its delegated search see the same source-checked projection.
  const sources = dreamSources(
    runtime,
    { agentId: role.id, conversation: ctx.conversation },
    allDreamSources,
  );
  const selected = readableCognitionVersion(
    db,
    role.id,
    assignedScope,
    key,
    Number(version),
    sources.read,
  );
  if (!selected) return null;
  const { item, row, evidenceIds } = selected;
  const historical = Number(version) < Number(item.latest);
  const latestId = `cognition:${key}:${item.latest}`;
  const currentReadable =
    lineageOffset !== undefined &&
    historical &&
    item.current_status === "active" &&
    readableCognitionVersion(
      db,
      role.id,
      assignedScope,
      key,
      Number(item.latest),
      sources.read,
    );
  return {
    id,
    kind,
    version: Number(version),
    latestVersion: Number(item.latest),
    status: row.status,
    currentStatus: item.current_status,
    ...(lineageOffset !== undefined && {
      historical,
      ...(currentReadable && { currentId: latestId }),
    }),
    scopeId: row.scope_id,
    fromPrivate: Boolean(row.from_private),
    title: String(row.subject_key),
    body: String(row.content),
    reason: String(item.reason),
    epistemicStatus: row.epistemic_status,
    time: String(item.created_at),
    evidenceIds,
    ...(lineageOffset !== undefined &&
      modelEvidenceLineage(runtime, ctx, row, lineageOffset)),
  };
}

/** Recheck the exact revision and all sources before a public text action.
 * An independently read event remains a direct source on the calling context.
 * @param {any} runtime @param {any} ctx @param {string} ref
 */
export function groupCognitionReferences(runtime, ctx, ref) {
  const [kind, key, version] = ref.split(":");
  if (
    kind !== "cognition" ||
    !key ||
    !Number.isSafeInteger(Number(version)) ||
    ref !== `cognition:${key}:${Number(version)}`
  )
    return null;
  const sources = dreamSources(runtime, ctx, allDreamSources);
  const selected = readableCognitionVersion(
    runtime.memory.db,
    ctx.agentId,
    null,
    key,
    Number(version),
    sources.read,
  );
  if (!selected || selected.row.from_private) return null;
  const group = (/** @type {string} */ scope) => /^group:\d+$/.test(scope);
  const scopes = JSON.parse(selected.row.source_scopes_json);
  if (
    !scopes.length ||
    !scopes.every(group) ||
    (selected.row.scope_id !== "global" && !group(selected.row.scope_id))
  )
    return null;

  const references = new Set([ref]);
  for (const item of storedEvidence(runtime.memory.db, selected.row)) {
    const trace = sources.readLineage(
      item.source_id,
      item.source_revision || undefined,
    );
    if (
      !trace ||
      trace.incomplete ||
      !trace.roots.length ||
      !trace.source.sourceScopes.length ||
      !trace.source.sourceScopes.every(group)
    )
      return null;
    for (const root of trace.roots) {
      const event = root.type === "event" && sources.read(root.id);
      if (
        !event ||
        !group(event.scopeId) ||
        !event.sourceScopes.every(group) ||
        !["message.received", "message.sent"].includes(event.kind || "")
      )
        return null;
      references.add(root.id);
    }
    references.add(item.source_id);
  }
  return references;
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {string} agentId
 * @param {string|null} scope
 * @param {string} id
 * @param {number} version
 * @param {ReturnType<typeof dreamSources>["read"]} read
 */
function readableCognitionVersion(db, agentId, scope, id, version, read) {
  const item = prepared(
    db,
    `SELECT r.after_json,r.reason,r.created_at,c.version AS latest,c.status AS current_status FROM cognition_revisions r JOIN cognitions c ON c.agent_id=r.agent_id AND c.id=r.cognition_id WHERE r.agent_id=? AND r.cognition_id=? AND r.version=?`,
  ).get(agentId, id, version);
  if (!item) return null;
  const row = /** @type {import("./store.mjs").Cognition|null} */ (
    JSON.parse(String(item.after_json))
  );
  if (!row || (scope && row.scope_id !== "global" && row.scope_id !== scope))
    return null;
  const evidenceIds = visibleCognitionEvidence(db, row, read);
  if (
    !evidenceIds ||
    (scope &&
      JSON.parse(row.source_scopes_json).some(
        (/** @type {string} */ s) => s !== "global" && s !== scope,
      ))
  )
    return null;
  return { item, row, evidenceIds };
}

/** @param {any} runtime @param {any} ctx @param {Parameters<typeof storedEvidence>[1]} row @param {number} offset */
function modelEvidenceLineage(runtime, ctx, row, offset) {
  const refs = storedEvidence(runtime.memory.db, row);
  // Page by direct reference; roots retain their identity across pages.
  const end = offset + 8;
  const sources = dreamSources(
    runtime,
    { agentId: ctx.agentId, conversation: ctx.conversation },
    {
      ...allDreamSources,
      ...(ctx.runtimeKind === "functional-agent" &&
      ctx.evidenceBeforeSeq != null
        ? { events: ctx.evidenceBeforeSeq - 1 }
        : {}),
    },
  );
  const boundary =
    ctx.runtimeKind === "functional-agent"
      ? recallBoundary(runtime, ctx)
      : null;
  return {
    evidenceLineage: cognitionEvidenceLineage(
      sources,
      refs.slice(offset, end),
      {
        allowRoot: ({ id, type }) =>
          type !== "event" || !boundary || boundary.allowed({ id }),
      },
    ),
    nextLineageOffset: end < refs.length ? end : null,
  };
}

/** @param {any} runtime @param {any} ctx @param {{terms:string[],kind?:string,offset?:number,limit?:number}} options */
export function searchChatDreams(
  runtime,
  ctx,
  { terms, kind, offset = 0, limit = 8 },
) {
  const role = runtime.agent(ctx.agentId);
  const scope = sourceScope(ctx.conversation);
  const entries = [];
  if (role.dream?.enabled && canReadLibrary(ctx, scope)) {
    const queries = [];
    if (kind !== "story" && role.dream.cognitive?.enabled)
      queries.push(
        `SELECT 'cognition:'||id||':'||version AS ref, updated_at AS time, subject_key||' '||content AS text FROM cognitions WHERE agent_id=$role AND status='active'`,
      );
    if (kind !== "cognition" && role.dream.imaginative?.enabled)
      queries.push(
        `SELECT 'story:'||dream_id AS ref,created_at AS time,title||' '||narrative||' '||themes_json AS text FROM imaginative_dreams WHERE agent_id=$role AND fictional=1`,
      );
    if (queries.length) {
      const sql = `WITH library AS (${queries.join(" UNION ALL ")}), hits AS (SELECT ref,time,(SELECT count(*) FROM json_each($terms) WHERE instr(lower(text),lower(value))>0) AS score FROM library) SELECT ref FROM hits WHERE score>0 OR $terms='[]' ORDER BY score DESC,time DESC,ref`;
      const params = {
        $role: role.id,
        $terms: JSON.stringify(terms),
      };
      let skipped = 0;
      for (const row of prepared(runtime.memory.db, sql).iterate(params)) {
        const dream = readChatDream(runtime, ctx, String(row.ref));
        if (!dream || skipped++ < offset) continue;
        entries.push({
          id: dream.id,
          kind: dream.kind,
          title: dream.title,
          body: dream.body.slice(0, 180),
          time: dream.time,
          evidenceIds: dream.evidenceIds,
          ...("scopeId" in dream && {
            scopeId: dream.scopeId,
            fromPrivate: dream.fromPrivate,
          }),
          ...(dream.fictional && { fictional: true, label: dream.label }),
        });
        if (entries.length > limit) break;
      }
    }
  }
  return {
    items: entries.slice(0, limit),
    nextOffset: entries.length > limit ? offset + limit : null,
  };
}
