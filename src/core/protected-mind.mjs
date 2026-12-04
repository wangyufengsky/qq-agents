// @ts-check
import {
  parseSocialMarker,
  socialRecordSources,
  socialWindowHistoryAllowed,
  trackSocial,
} from "./social-protection.mjs";
import {
  githubMarker,
  githubPrivateContext,
  privateGithubSources,
} from "../github/policy.mjs";
import { sourceClass } from "./outbound-policy.mjs";
import { recallBoundary } from "./recall-boundary.mjs";

/** @type {WeakMap<object, any>} */
const protectedLookups = new WeakMap();

/** @param {any} runtime */
function protectedLookup(runtime) {
  const db = runtime.memory.db;
  let lookup = protectedLookups.get(db);
  if (!lookup) {
    lookup = db.prepare(
      "SELECT conversation AS origin_conversation, payload AS value FROM events WHERE agent_id=?1 AND id=?2 UNION ALL SELECT NULL, metadata AS value FROM diaries WHERE agent_id=?1 AND id=?2 UNION ALL SELECT conversation, value FROM work_notes WHERE agent_id=?1 AND id=?2 UNION ALL SELECT NULL, value FROM intentions WHERE agent_id=?1 AND id=?2 UNION ALL SELECT NULL, value FROM self_candidates WHERE agent_id=?1 AND id=?2",
    );
    protectedLookups.set(db, lookup);
  }
  return lookup;
}

/** Collect referenced evidence IDs from any stored event/diary/mind record.
 * @param {any} value */
function referencedEvidence(value) {
  return [
    ...(value.evidence || []),
    ...(value.counterEvidence || []),
    ...(value.app?.evidence || []),
    ...(value.eventIds || []),
    ...[
      value.rootEventId,
      value.sourceEventId,
      value.confirmedEventId,
      value.source?.eventId,
      value.app?.source?.eventId,
    ].filter((/** @type {any} */ id) => typeof id === "string"),
    ...(value.sources || [])
      .flatMap((/** @type {any} */ source) => [
        source.eventId,
        source.sourceEventId,
        source.recordId,
      ])
      .filter((/** @type {any} */ id) => typeof id === "string"),
    ...(value.evidenceSnapshot?.references || [])
      .map((/** @type {any} */ reference) => reference.id)
      .filter((/** @type {any} */ id) => typeof id === "string"),
    ...(value.counterEvidenceSnapshot?.references || [])
      .map((/** @type {any} */ reference) => reference.id)
      .filter((/** @type {any} */ id) => typeof id === "string"),
  ];
}

/**
 * Single source of truth for genuinely protected context sources.
 * Only inspects high-risk boundaries:
 * - active protected work (@work:*)
 * - local operations outputs (operations:* / operations-result:* / @work:* records / protectedOperations)
 * - private GitHub repositories (github-private:* / protectedRepositories)
 * - private home social sources (social:* / social-grant:* / social-invitation:* / protectedSocialSources)
 *
 * Ordinary chats, personal diaries, mind records, unknown-legacy markers,
 * peer-Qzone reads and long provenance chains never trigger restriction.
 *
 * @param {any} runtime
 * @param {any} ctx
 * @param {{ ids?: Iterable<string>, allowPrivateRepositoryInContext?: boolean, allowCurrentSocialWindow?: boolean }} [options]
 */
export function restrictedSources(
  runtime,
  ctx,
  {
    ids = ctx.privateRead || [],
    allowPrivateRepositoryInContext = false,
    allowCurrentSocialWindow = false,
  } = {},
) {
  const protectedWork = Boolean(runtime.protectedWork?.context(ctx));
  const operationIds = new Set();
  const repositories = new Set();
  const social = new Set();
  const pending = [...ids];
  const seen = new Set();
  const lookup = protectedLookup(runtime);

  while (pending.length) {
    const id = pending.pop();
    if (typeof id !== "string" || seen.has(id)) continue;
    seen.add(id);

    if (/^(operations|operations-result):/.test(id)) operationIds.add(id);
    else if (id.startsWith("github-private:"))
      repositories.add(id.slice("github-private:".length).toLowerCase());
    else if (/^social(?::|-grant:|-invitation:)/.test(id)) {
      if (!parseSocialMarker(id)) throw Error("INVALID_PROTECTION_METADATA");
      social.add(id);
    }

    for (const row of lookup.all(ctx.agentId, id)) {
      const value = JSON.parse(row.value);
      const scopes = [
        row.origin_conversation,
        value.conversation,
        value.writtenIn?.conversation,
        value.createdIn?.conversation,
        value.app?.source?.conversation,
      ];
      if (
        value.protectedOperations === true ||
        scopes.some(
          (scope) => typeof scope === "string" && scope.startsWith("@work:"),
        )
      )
        operationIds.add(id);
      for (const repo of value.protectedRepositories || [])
        repositories.add(String(repo).toLowerCase());
      for (const marker of socialRecordSources(value)) social.add(marker);
      for (const reference of [
        ...(value.evidenceSnapshot?.references || []),
        ...(value.counterEvidenceSnapshot?.references || []),
      ]) {
        const meta = reference?.metadata;
        if (!meta) continue;
        if (meta.protectedOperations === true)
          operationIds.add(
            typeof reference.id === "string" ? reference.id : id,
          );
        for (const repo of meta.protectedRepositories || [])
          repositories.add(String(repo).toLowerCase());
        for (const marker of socialRecordSources(meta)) social.add(marker);
      }
      pending.push(...referencedEvidence(value));
    }
  }

  let protectedRepositories = [...repositories].sort();
  if (allowPrivateRepositoryInContext && protectedRepositories.length) {
    const agent = runtime.config?.agents?.find(
      (/** @type {any} */ a) => a.id === ctx.agentId,
    );
    if (agent && githubPrivateContext(agent, ctx.conversation))
      protectedRepositories = [];
  }

  let protectedSocialSources = [...social].sort();
  if (
    allowCurrentSocialWindow &&
    protectedSocialSources.length &&
    socialWindowHistoryAllowed(runtime, ctx, protectedSocialSources)
  )
    protectedSocialSources = [];

  const sortedOperationIds = [...operationIds].sort();
  const protectedOperations = sortedOperationIds.length > 0;
  /** @type {("protected-work" | "operations" | "private-repository" | "social-private")[]} */
  const reasons = [];
  if (protectedWork) reasons.push("protected-work");
  if (protectedOperations) reasons.push("operations");
  if (protectedRepositories.length) reasons.push("private-repository");
  if (protectedSocialSources.length) reasons.push("social-private");

  return {
    restricted: reasons.length > 0,
    protectedWork,
    protectedOperations,
    operationIds: sortedOperationIds,
    protectedRepositories,
    protectedSocialSources,
    reasons,
  };
}

// Keep ordinary private-chat provenance when same-role text crosses model sessions.
/** @param {any} runtime @param {any} ctx @returns {string[]} */
export function privateConversationScopes(runtime, ctx) {
  const scopes = new Set();
  const add = (/** @type {unknown} */ value) => {
    if (typeof value === "string" && /^private:[1-9]\d{0,19}$/.test(value))
      scopes.add(value);
  };
  add(ctx.conversation);
  const eventScope = runtime.memory.db.prepare(
    "SELECT coalesce(json_extract(payload, '$.app.source.conversation'),conversation) AS scope FROM events WHERE agent_id=? AND id=?",
  );
  for (const id of ctx.privateRead) {
    if (id.startsWith("context:")) add(id.slice("context:".length));
    else add(eventScope.get(ctx.agentId, id)?.scope);
  }
  return [...scopes];
}

// Protection from the entire context, not only model-selected evidence IDs.
/** @param {any} runtime @param {any} ctx */
export function contextProtection(runtime, ctx) {
  const state = restrictedSources(runtime, ctx);
  return {
    protectedSocialSources: state.protectedSocialSources,
    protectedPeerQzoneTargets: [],
    protectedRepositories: state.protectedRepositories,
    protectedOperations: state.protectedOperations,
  };
}
/** @param {any} runtime @param {any} ctx @param {any[]} notes */
export function trackMindRecords(runtime, ctx, notes, kind = "work-note") {
  // Every model-facing record return and implicit handoff restores durable
  // markers; deleting an original source cannot erase read protection.
  for (const note of notes || []) {
    if (!note || typeof note !== "object") continue;
    if (note.id) ctx.privateRead.add(note.id);
    trackSocial(ctx, note);
    if (ctx.runtimeKind === "subject-social")
      for (const scope of [
        note.conversation,
        note.writtenIn?.conversation,
        typeof note.writtenIn === "string" ? note.writtenIn : null,
        note.createdIn?.conversation,
        typeof note.createdIn === "string" ? note.createdIn : null,
      ]) {
        if (typeof scope !== "string") continue;
        if (scope.startsWith("@work:"))
          ctx.privateRead.add("operations:" + scope);
      }
    for (const id of [
      ...(note.evidence || []),
      ...(note.counterEvidence || []),
      ...(note.metadata?.evidence || []),
      ...(note.app?.evidence || []),
      ...(note.payload?.app?.evidence || []),
      ...(note.evidenceSnapshot?.entryIds || []),
      ...(note.counterEvidenceSnapshot?.entryIds || []),
      ...(note.evidenceSnapshot?.references || []).map(
        (/** @type {any} */ r) => r.id,
      ),
      ...(note.counterEvidenceSnapshot?.references || []).map(
        (/** @type {any} */ r) => r.id,
      ),
      ...(note.sources || []).flatMap((/** @type {any} */ s) => [
        s.eventId,
        s.sourceEventId,
        s.recordId,
      ]),
      note.eventId,
      note.sourceEventId,
      note.recordId,
      note.app?.source?.eventId,
      note.payload?.app?.source?.eventId,
    ].filter((/** @type {any} */ id) => typeof id === "string"))
      ctx.privateRead.add(id);
    for (const reference of [
      ...(note.evidenceSnapshot?.references || []),
      ...(note.counterEvidenceSnapshot?.references || []),
    ]) {
      trackSocial(ctx, reference.metadata);
      for (const repo of reference.metadata?.protectedRepositories || [])
        ctx.privateRead.add(githubMarker(repo));
      if (reference.metadata?.protectedOperations)
        ctx.privateRead.add(
          "operations:" + kind + ":" + (reference.id || "frozen"),
        );
    }
    for (const repo of note.protectedRepositories || [])
      ctx.privateRead.add(githubMarker(repo));
    if (
      note.protectedOperations ||
      (note.evidence || []).some(
        (/** @type {string} */ id) =>
          sourceClass(runtime, ctx, id) === "operations",
      )
    )
      ctx.privateRead.add("operations:" + kind + ":" + (note.id || kind));
  }
  for (const repo of privateGithubSources(ctx, runtime))
    ctx.privateRead.add(githubMarker(repo));
  ctx.persistTaint?.();
}

/** Every actual returned memory shape is traversed, including nested card/item
 * history and mood recent arrays. Container IDs are not provenance IDs.
 * @param {any} runtime @param {any} ctx @param {any} result */
export function trackSocialMindOutput(runtime, ctx, result) {
  if (ctx.runtimeKind !== "subject-social") return;
  const pending = [result],
    seen = new Set(),
    records = [];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (seen.size > 1000) {
      ctx.socialSendingClosed = true;
      throw Error("SOCIAL_SOURCE_DENIED");
    }
    if (!Array.isArray(value)) records.push({ ...value, id: undefined });
    pending.push(
      ...Object.values(value).filter((v) => v && typeof v === "object"),
    );
  }
  trackMindRecords(runtime, ctx, records, "social-input");
  for (const value of records)
    try {
      recallBoundary(runtime, ctx).assert(value);
    } catch {
      ctx.socialSendingClosed = true;
      throw Error("SOCIAL_SOURCE_DENIED");
    }
}
