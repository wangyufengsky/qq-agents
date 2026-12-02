// @ts-check
import { recordCognitionCitation } from "../core/disclosure-reads.mjs";
import { receiveCognitions } from "./influence.mjs";
import { prepared } from "../core/recall-boundary.mjs";
import { visibleCognitionEvidence } from "./store.mjs";
import {
  dreamSources,
  sourceScope,
  allDreamSources,
} from "./source-filter.mjs";
import { storyOpening } from "./consumption.mjs";

/** @typedef {import("./store.mjs").Cognition} Cognition */
/** @typedef {{cognitionRefs?:string[],citations?:[string,string][],shown?:Record<string,number>,line:string,evidenceIds:string[],commitDream?:()=>void}} Opening */
/** @typedef {{line:string,refresh:() => Opening}} PreparedOpening */

/** @typedef {{id:string,version:number,content?:string,status?:string,fromPrivate?:boolean}} OpeningItem */
/** @typedef {{summary:string,source_refs_json:string,cognition_version:number,scope_id:string}} AwakeningRow */
/** @param {OpeningItem[]} items @param {AwakeningRow[]} caches @param {number} budget */
function cognitionLine(items, caches, budget) {
  const summaries = [];
  let remaining = budget;
  const positions = new Map(items.map((item, index) => [item.id, index]));
  for (const cache of caches) {
    if (!remaining || cache.summary.length > remaining) continue;
    const refs = /** @type {{id:string,version:number}[]} */ (
      JSON.parse(cache.source_refs_json)
    );
    // A cache names exact versions already visible in this opening.
    const matching = refs.flatMap(({ id, version }) => {
      const index = positions.get(id);
      return index !== undefined && items[index].version === version
        ? [index]
        : [];
    });
    if (
      !matching.length ||
      matching.length !== refs.length ||
      matching.map((index) => items[index].content).join("\n") !== cache.summary
    )
      continue;
    summaries.push({
      scopeId: cache.scope_id,
      items: matching.map((index) => index + 1),
      ...(matching.some((index) => items[index].fromPrivate) && {
        fromPrivate: true,
      }),
    });
    remaining -= cache.summary.length;
  }

  return items.length
    ? `长期认知（本轮资料。根据认识状态理解，遇到分歧按原文核对。标为 disputed、archived 或 deleted 时，停止沿用该 ID 的旧认知。fromPrivate 表示材料含其他私聊来源，请结合当时的关系和当前场合决定如何表达）：${JSON.stringify(items)}${summaries.length ? `\n\n醒来摘要（序号对应上方认知，从 1 起）：${JSON.stringify(summaries)}` : ""}`
    : "";
}
/** @param {any} runtime @param {{agentId:string,conversation:string}} ctx @param {{fresh:boolean,personIds?:string[],onDemand?:boolean}} options @returns {PreparedOpening|null} */
function cognitionOpening(
  runtime,
  ctx,
  { fresh, personIds = [], onDemand = false },
) {
  const { agentId, conversation } = ctx;
  const scope = sourceScope(conversation);
  const role = runtime.agent(agentId);
  if (scope === "global") return null;
  const enabled = role.dream?.enabled && role.dream.cognitive.enabled;
  if (!enabled && !fresh) return null;
  const memory = runtime.memory.bind(agentId),
    db = memory.db;
  const previouslyShown = memory.state(conversation).cognitionsShown;
  if (!enabled) {
    const empty = { shown: {}, line: "", evidenceIds: [] };
    return previouslyShown ? { line: "", refresh: () => empty } : null;
  }
  /** @type {Record<string,number>} */
  const shown = fresh ? {} : { ...previouslyShown };
  const people = new Set(personIds);
  // A deletion status can invalidate a previously delivered item even when
  // its last supporting source was erased. No deleted material is projected.
  const purgeRevision = prepared(
    db,
    "SELECT 1 FROM cognition_revisions WHERE agent_id=? AND cognition_id=? AND version=? AND op IN ('PURGE_REBUILD','CORRECTION_SUPERSEDED','EVIDENCE_REVISION_UNKNOWN')",
  );
  const purged = (/** @type {Cognition} */ row) =>
    row.status === "disputed" &&
    !!purgeRevision.get(agentId, row.id, row.version);
  const { read } = dreamSources(runtime, ctx, allDreamSources, {
    skipUnavailableBoard: true,
  });
  const candidate = prepared(
    db,
    `SELECT c.* FROM cognitions c WHERE c.agent_id=? AND (?=0 OR c.id IN (SELECT key FROM json_each(?))) AND (
      (c.status='active' AND (c.scope_id=? OR c.scope_id='global' OR EXISTS (
        SELECT 1 FROM json_each(?) p WHERE c.subject_key LIKE 'user:'||p.value||':%'
      ))) OR (c.status IN ('disputed','archived') AND EXISTS (
        SELECT 1 FROM json_each(?) s WHERE s.key=c.id AND s.value<c.version
      ))
    )
    ORDER BY c.status='active',c.importance DESC,c.updated_at DESC,c.id`,
  );
  const rows = /** @type {Iterable<Cognition>} */ (
    candidate.iterate(
      agentId,
      Number(onDemand),
      JSON.stringify(shown),
      scope,
      JSON.stringify([...people]),
      JSON.stringify(shown),
    )
  );
  let core = role.dream.budget.contextCoreChars,
    scene = role.dream.budget.contextSceneChars;
  /** @type {{item:OpeningItem,fingerprints:Map<string,string>,removed?:boolean}[]} */
  const candidates = [];
  const stillPresent = prepared(
    db,
    "SELECT 1 FROM cognitions WHERE agent_id=? AND id=?",
  );
  const removed = /** @type {{key:string,value:number}[]} */ (
    prepared(
      db,
      `SELECT s.key,s.value FROM json_each(?) s WHERE NOT EXISTS (
        SELECT 1 FROM cognitions c WHERE c.agent_id=? AND c.id=s.key
      ) ORDER BY s.key`,
    ).all(JSON.stringify(shown), agentId)
  );
  for (const { key, value } of removed) {
    const item = { id: key, version: value, status: "deleted" };
    const size = JSON.stringify(item).length + 1;
    // A deleted row no longer identifies its scope. Use either existing
    // allowance while preserving the core allowance when scene has room.
    if (size <= scene) scene -= size;
    else if (size <= core) core -= size;
    else continue;
    candidates.push({ item, fingerprints: new Map(), removed: true });
  }
  for (const row of rows) {
    if (core < 1 && scene < 1) break;
    if (row.version <= (shown[row.id] ?? 0)) continue;
    const own = row.scope_id === "global";
    if ((own ? core : scene) < 1) continue;
    /** @type {Map<string,string>} */
    const fingerprints = new Map();
    const evidence = purged(row)
      ? []
      : visibleCognitionEvidence(db, row, (id, revision) => {
          const source = read(id, revision);
          if (source)
            fingerprints.set(
              JSON.stringify([id, revision]),
              source.fingerprint,
            );
          return source;
        });
    if (!evidence) continue;
    const sourceScopes = /** @type {string[]} */ (
      JSON.parse(row.source_scopes_json)
    );
    const fromPrivate =
      Boolean(row.from_private) &&
      sourceScopes.some(
        (source) => source.startsWith("private:") && source !== scope,
      );
    const item = {
      id: row.id,
      version: row.version,
      category: row.category,
      ...(row.status === "active"
        ? { content: row.content, epistemicStatus: row.epistemic_status }
        : { status: row.status }),
      ...(fromPrivate && { fromPrivate }),
    };
    const size = JSON.stringify(item).length + 1;
    if (size > (own ? core : scene)) continue;
    if (own) core -= size;
    else scene -= size;
    candidates.push({ item, fingerprints });
  }
  const cacheQuery = prepared(
    db,
    `SELECT summary,source_refs_json,cognition_version,scope_id FROM awakening_contexts
    WHERE agent_id=? AND scope_id IN ('global',?) ORDER BY CASE WHEN scope_id=? THEN 0 ELSE 1 END`,
  );
  const caches = /** @type {AwakeningRow[]} */ (
    cacheQuery.all(agentId, scope, scope)
  );
  const version = new Map(
    caches.map((row) => [row.scope_id, row.cognition_version]),
  );
  const line = cognitionLine(
    candidates.map(({ item }) => item),
    caches,
    role.dream.budget.awakeningSummaryChars,
  );
  return {
    line,
    refresh() {
      // The initial selection accounts for capacity. After backend and image
      // preparation, only unchanged, still-readable items may enter the input.
      const currentRole = runtime.agent(agentId);
      const currentShown = fresh
        ? {}
        : { ...memory.state(conversation).cognitionsShown };
      const currentSources = dreamSources(runtime, ctx, allDreamSources, {
        skipUnavailableBoard: true,
      });
      const currentRow = prepared(
        db,
        "SELECT * FROM cognitions WHERE agent_id=? AND id=? AND version=? AND status=?",
      );
      const items = [],
        evidenceIds = new Set();
      /** @type {[string,string][]} */
      const citations = [];
      if (currentRole.dream?.enabled && currentRole.dream.cognitive.enabled)
        for (const { item, fingerprints, removed } of candidates) {
          if (removed) {
            if (
              currentShown[item.id] === item.version &&
              !stillPresent.get(agentId, item.id)
            ) {
              items.push(item);
              delete currentShown[item.id];
            }
            continue;
          }
          if (item.version <= (currentShown[item.id] ?? 0)) continue;
          if (item.status && !currentShown[item.id]) continue;
          const record = /** @type {Cognition|undefined} */ (
            currentRow.get(
              agentId,
              item.id,
              item.version,
              item.status ?? "active",
            )
          );
          if (!record) continue;
          const evidence = purged(record)
            ? []
            : visibleCognitionEvidence(db, record, (id, revision) => {
                const source = currentSources.read(id, revision);
                return source &&
                  source.fingerprint ===
                    fingerprints.get(JSON.stringify([id, revision]))
                  ? source
                  : null;
              });
          if (!evidence || evidence.length !== fingerprints.size) continue;
          items.push(item);
          currentShown[item.id] = item.version;
          for (const id of evidence) {
            evidenceIds.add(id);
            citations.push([id, `cognition:${item.id}:${item.version}`]);
          }
        }
      return {
        shown: currentShown,
        cognitionRefs: items
          .filter((item) => !item.status)
          .map((item) => `cognition:${item.id}:${item.version}`),
        citations,
        evidenceIds: [...evidenceIds],
        line: cognitionLine(
          items,
          /** @type {AwakeningRow[]} */ (
            cacheQuery.all(agentId, scope, scope)
          ).filter(
            (row) => version.get(row.scope_id) === row.cognition_version,
          ),
          currentRole.dream.budget.awakeningSummaryChars,
        ),
      };
    },
  };
}

/** @param {any} runtime @param {{agentId:string,conversation:string}} ctx @param {{fresh:boolean,personIds?:string[],onDemand?:boolean}} options @returns {PreparedOpening|null} */
export function cognitionContext(runtime, ctx, options) {
  const cognition = cognitionOpening(runtime, ctx, options);
  const story =
    options.onDemand || sourceScope(ctx.conversation) === "global"
      ? null
      : storyOpening(runtime, ctx, options.fresh);
  if (!story) return cognition;
  const line = (
    /** @type {string|undefined} */ cognitive,
    /** @type {typeof story.projection} */ fictional,
  ) =>
    [
      cognitive,
      fictional &&
        `${fictional.label} ${JSON.stringify({ title: fictional.title, summary: fictional.summary })}`,
    ]
      .filter(Boolean)
      .join("\n\n");
  return {
    line: line(cognition?.line, story.projection),
    refresh() {
      const refreshed = cognition?.refresh();
      const fictional = story.refresh();
      return {
        ...refreshed,
        line: line(refreshed?.line, fictional),
        evidenceIds: refreshed?.evidenceIds ?? [],
        commitDream: () => story.commit(!!fictional),
      };
    },
  };
}

/** @param {any} memory @param {{conversation:string,turnId:string,inputEpoch?:unknown,privateRead:Set<string>,persistTaint?:()=>void}} ctx @param {Opening|null} opening */
export function commitCognitionContext(memory, ctx, opening) {
  if (!opening) return;
  const state = memory.state(ctx.conversation);
  if (state.lastTurnId !== ctx.turnId) return;
  if (opening.shown)
    memory.setState(ctx.conversation, {
      ...state,
      cognitionsShown: opening.shown,
    });
  receiveCognitions(ctx, opening.cognitionRefs ?? []);
  opening.commitDream?.();
  if (opening.citations) {
    for (const [id, owner] of opening.citations)
      recordCognitionCitation(ctx.privateRead, id, owner);
  } else {
    for (const id of opening.evidenceIds) ctx.privateRead.add(id);
  }
  if (opening.evidenceIds.length) ctx.persistTaint?.();
}
