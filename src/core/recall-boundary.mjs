import {
  currentGardenObservation,
  currentPropertyGift,
  propertyGiftRef,
} from "../gaia/property-gift-evidence.mjs";
import {
  confirmedSocietyFact,
  currentGardenCareFact,
  confirmedWorkSource,
  isWorldExperience,
  worldExperienceSocietySource,
} from "../memory/world-experience.mjs";
import { WORLD } from "./world-scope.mjs";
import {
  residentSpeechWasPresented,
  residentSpeechWasPublished,
} from "../gaia/resident-signals.mjs";
import {
  hasRecallNotice,
  messageWithdrawal,
  RECALL_NOTICE_BODY,
} from "../memory/recalls.mjs";
import { assertHomeSceneMedia } from "../home/scene-media.mjs";
import { socialSources, socialRecordSources } from "./social-protection.mjs";
import {
  hasPeerQzoneRecord,
  PEER_QZONE_NOTICE,
} from "./peer-qzone-protection.mjs";
import { restrictedSources } from "./protected-mind.mjs";
import { isProjectWork } from "./functional-agents.mjs";

// Boundary checks run per row and per referenced ID; compile each query once.
const statements = new WeakMap();
export function prepared(db, sql) {
  let cache = statements.get(db);
  if (!cache) statements.set(db, (cache = new Map()));
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}
// Notes, intents and Self candidates that an ID may name directly.
export function storedMindRecords(db, agentId, id) {
  return ["work_notes", "intentions", "self_candidates"].flatMap((table) => {
    const row = prepared(
      db,
      `SELECT value FROM ${table} WHERE agent_id=? AND id=?`,
    ).get(agentId, id);
    return row ? [JSON.parse(row.value)] : [];
  });
}

const functionalEventFields = [
  "id",
  "seq",
  "type",
  "conversation",
  "connectionId",
  "senderId",
  "senderName",
  "messageId",
  "occurredAt",
  "observedAt",
  "status",
  "direction",
  "timeBasis",
  "body",
  "bodyTruncated",
  "sourceKind",
];

// Only the message's own text and basic metadata belong to this projection.
// Corrections can reference another chat, and raw payloads or scene children
// can have separate sources and protection.
function functionalEventProjection(row) {
  return Object.fromEntries(
    functionalEventFields
      .filter((key) => Object.hasOwn(row, key))
      .map((key) => [key, row[key]]),
  );
}

// This is a read boundary, not declassification. Stored records and the
// protection of any context that already saw them remain unchanged.
export function recallBoundary(
  runtime,
  ctx,
  { publicOnly = false, redactWithdrawn = false } = {},
) {
  const functional = ctx.runtimeKind === "functional-agent";
  publicOnly ||= functional;
  const privileged = !publicOnly && !!runtime.protectedWork?.context(ctx);
  const restricted = (value) =>
    value?.protectedOperations === true ||
    value?.protectedRepositories?.length > 0;
  const protectedIds = new Map();
  function protectedId(id) {
    if (typeof id !== "string") return false;
    if (!protectedIds.has(id)) {
      const state = restrictedSources(runtime, ctx, { ids: [id] });
      protectedIds.set(
        id,
        state.protectedOperations || state.protectedRepositories.length > 0,
      );
    }
    return protectedIds.get(id);
  }
  const worldSourcesCurrent = new Map();
  const residentSourcesCurrent = new Map();
  const desktopArchive = /^@desktop(?:$|-)/;
  const hideLegacyDesktop =
    !desktopArchive.test(ctx.conversation) &&
    (runtime.worldResidents?.enabled(ctx.agentId) ||
      runtime.memory.bind(ctx.agentId).state(WORLD).worldIdentity);
  function hiddenResidentSource(id) {
    if (!residentSourcesCurrent.has(id)) {
      const stored = prepared(
        runtime.memory.db,
        `SELECT conversation,origin,direction,kind,payload,body FROM events WHERE agent_id=? AND id=?
          AND (kind IN ('gaia.heard','gaia.spoke') OR conversation='@desktop' OR conversation LIKE '@desktop-%')`,
      ).get(ctx.agentId, id);
      let current = true;
      if (stored && desktopArchive.test(stored.conversation))
        current = !hideLegacyDesktop;
      else if (stored) {
        current = false;
        if (
          stored.conversation === "@world" &&
          stored.origin === "gaia" &&
          stored.direction === (stored.kind === "gaia.spoke" ? "out" : "in")
        ) {
          try {
            const source = JSON.parse(stored.payload);
            const presence = runtime.worldResidents?.presence(ctx.agentId);
            current =
              presence?.worldId === source.worldId &&
              presence?.generation === source.generation &&
              runtime.gaia.readHistory((db) =>
                (stored.kind === "gaia.spoke"
                  ? residentSpeechWasPublished
                  : residentSpeechWasPresented)(
                  db,
                  ctx.agentId,
                  source,
                  stored.body,
                ),
              );
          } catch {
            current = false;
          }
        }
      }
      residentSourcesCurrent.set(id, current);
    }
    return !residentSourcesCurrent.get(id);
  }
  /** @param {any} runtime @param {string} agentId @param {any} value */
  function propertyGiftStillReadable(runtime, agentId, value) {
    const ref = propertyGiftRef(value.propertyGift);
    if (!ref) return false;
    try {
      return runtime.gaia.readHistory(
        (/** @type {import("node:sqlite").DatabaseSync} */ db) =>
          currentPropertyGift(db, agentId, ref, value.worldId),
      );
    } catch {
      return false;
    }
  }
  function hiddenWorldSource(id) {
    if (!worldSourcesCurrent.has(id)) {
      const stored = prepared(
        runtime.memory.db,
        `SELECT kind,origin,conversation,direction,status,payload FROM events WHERE agent_id=? AND id=? AND
        (kind='garden.observation' OR (kind='gaia.experience' AND (
          json_type(payload,'$.societyFact')='object' OR json_type(payload,'$.objectSource') IS NOT NULL OR
          json_type(payload,'$.gardenCareFact')='object' OR json_type(payload,'$.propertyGift') IS NOT NULL)))`,
      ).get(ctx.agentId, id);
      if (!stored) worldSourcesCurrent.set(id, true);
      else {
        const value = JSON.parse(stored.payload);
        if (stored.kind === "garden.observation") {
          try {
            worldSourcesCurrent.set(
              id,
              stored.origin === "garden" &&
                stored.conversation === "@garden" &&
                stored.direction === "internal" &&
                runtime.gaia.readHistory((db) =>
                  currentGardenObservation(db, ctx.agentId, value),
                ),
            );
          } catch {
            worldSourcesCurrent.set(id, false);
          }
          return !worldSourcesCurrent.get(id);
        }
        const fact = worldExperienceSocietySource(value);
        worldSourcesCurrent.set(
          id,
          isWorldExperience(stored) &&
            (Object.hasOwn(value, "propertyGift")
              ? propertyGiftStillReadable(runtime, ctx.agentId, value)
              : value.gardenCareFact
                ? currentGardenCareFact(
                    runtime,
                    ctx.agentId,
                    value.gardenCareFact,
                    value.worldId,
                  )
                : Object.hasOwn(value, "objectSource")
                  ? confirmedWorkSource(runtime, ctx.agentId, value)
                  : !!fact &&
                    confirmedSocietyFact(
                      runtime,
                      ctx.agentId,
                      value.worldId,
                      fact,
                      value.observedAvatarId,
                      publicOnly ? undefined : ctx,
                    )),
        );
      }
    }
    return !worldSourcesCurrent.get(id);
  }
  const allowed = sourcesAllowed;
  function sourcesAllowed(row) {
    if (
      isProjectWork(ctx.conversation) ||
      isProjectWork(row?.conversation) ||
      isProjectWork(row?.writtenIn?.conversation)
    )
      return false;
    if (
      row?.reminder &&
      row.target &&
      (publicOnly ||
        (ctx.conversation !== "@subject" && ctx.conversation !== row.target))
    )
      return false;
    if (functional) {
      const agent = runtime.agent(ctx.agentId);
      const memory = runtime.memory.bind(agent.id);
      const stored = prepared(
        memory.db,
        "SELECT * FROM events WHERE agent_id=? AND id=?",
      ).get(agent.id, row?.id ?? null);
      if (!stored || stored.seq >= (ctx.evidenceBeforeSeq ?? Infinity))
        return false;
      const ownWorld = isWorldExperience(stored);
      const sameChat =
        stored.connection_id === agent.connectionId &&
        stored.conversation === ctx.conversation &&
        ((stored.kind === "message.received" && stored.status === "observed") ||
          (stored.kind === "message.sent" && stored.status === "confirmed"));
      if (!ownWorld && !sameChat) return false;
      const record = memory.event(stored, ctx.conversation);
      if (
        record.recalled ||
        (stored.kind === "message.received" &&
          stored.message_id &&
          hasRecallNotice(memory.db, stored))
      )
        return false;
      row = record;
    }
    try {
      assertHomeSceneMedia(runtime, ctx, row);
    } catch {
      return false;
    }
    const ids = [
      row?.id,
      ...(row?.evidence || []),
      ...(row?.metadata?.evidence || []),
      ...(row?.payload?.app?.evidence || []),
      row?.payload?.app?.source?.eventId,
      ...(row?.counterEvidence || []),
      ...(row?.evidenceSnapshot?.references || []).map((ref) => ref.id),
      ...(row?.counterEvidenceSnapshot?.references || []).map((ref) => ref.id),
      ...(row?.sources || []).flatMap((s) => [
        s.eventId,
        s.sourceEventId,
        s.recordId,
      ]),
    ].filter((id) => typeof id === "string");
    if (hideLegacyDesktop && desktopArchive.test(row?.conversation))
      return false;
    if (ids.some(hiddenResidentSource)) return false;
    if (ids.some(hiddenWorldSource)) return false;
    const values = [
      row,
      row?.metadata,
      row?.payload,
      ...(row?.sources || []),
      ...(row?.evidenceSnapshot?.references || []).map((r) => r.metadata),
      ...(row?.counterEvidenceSnapshot?.references || []).map(
        (r) => r.metadata,
      ),
    ];
    if (
      socialSources(runtime, ctx, ids).length ||
      values.some((value) => socialRecordSources(value).length)
    )
      return false;
    if (privileged) {
      return runtime.protectedWork.canRead(ctx, row);
    }
    if (
      row?.conversation?.startsWith("@work:") ||
      row?.writtenIn?.conversation?.startsWith("@work:")
    )
      return false;
    return (
      ![
        row,
        row?.metadata,
        row?.payload,
        ...(row?.sources || []),
        ...(row?.evidenceSnapshot?.references || []).map((ref) => ref.metadata),
        ...(row?.counterEvidenceSnapshot?.references || []).map(
          (ref) => ref.metadata,
        ),
      ].some(restricted) && !ids.some(protectedId)
    );
  }
  function redactMessage(row) {
    if (
      !row.id ||
      (row.status === "recalled" &&
        row.recallNotice === RECALL_NOTICE_BODY &&
        !row.body &&
        !row.scene)
    )
      return row;
    const db = runtime.memory.db;
    const stored = prepared(
      db,
      "SELECT * FROM events WHERE agent_id=? AND id=?",
    ).get(ctx.agentId, row.id);
    const recalled = stored && messageWithdrawal(db, stored);
    return recalled
      ? {
          id: row.id,
          seq: stored.seq,
          type: stored.kind,
          conversation: stored.conversation,
          direction: stored.direction,
          occurredAt: stored.occurred_at,
          status: "recalled",
          recalled,
          recallNotice: RECALL_NOTICE_BODY,
        }
      : row;
  }

  function project(row) {
    if (!allowed(row)) return null;
    if (functional)
      return functionalEventProjection({
        ...row,
        ...(row.conversation === "@gaia" && { sourceKind: "world-experience" }),
      });
    if (redactWithdrawn) {
      const record = redactMessage(row);
      if (record !== row) return record;
    }
    // Scene projections omit protection metadata. Check their durable source
    // IDs too, and withhold the whole scene (including participant summaries).
    if (
      row.scene &&
      [
        ...(row.scene.messages || []),
        ...(row.scene.quoted || []),
        ...(row.scene.sharedRecords || []),
      ].some((item) => !allowed(item))
    ) {
      const { scene: _scene, ...safe } = row;
      return { ...safe, sceneWithheld: true };
    }
    if (redactWithdrawn && row.scene) {
      const { messages: sceneMessages = [], quoted: sceneQuotes = [] } =
        row.scene;
      const messages = sceneMessages.map(redactMessage);
      const quoted = sceneQuotes.map(redactMessage);
      if (
        messages.some((item, i) => item !== sceneMessages[i]) ||
        quoted.some((item, i) => item !== sceneQuotes[i])
      )
        return { ...row, scene: { ...row.scene, messages, quoted } };
    }
    return row;
  }
  return {
    allowed,
    // Project input verification checks its saved delivery grant separately.
    sourcesAllowed,
    project,
    assert(row) {
      if (!allowed(row)) throw Error("RECALL_SOURCE_NOT_ALLOWED");
    },
    // A bare ID may name an event or a stored mind record. Work tasks already
    // resolve both in canRead.
    assertId(id) {
      this.assert({ id });
      if (privileged) return;
      for (const row of storedMindRecords(runtime.memory.db, ctx.agentId, id))
        this.assert(row);
    },
    rows: (rows) => rows.map(project).filter(Boolean),
  };
}

export function recallPage(runtime, ctx, page, options) {
  const boundary = recallBoundary(runtime, ctx, options);
  const items = boundary.rows(page.items || []);
  const diaries = page.diaries && boundary.rows(page.diaries);
  const withheld =
    (page.items?.length || 0) -
    items.length +
    (page.diaries?.length || 0) -
    (diaries?.length || 0);
  const peerQzoneReminder = hasPeerQzoneRecord(runtime, ctx, [
    ...items,
    ...(diaries || []),
  ]);
  const notices = [
    page.notice || "",
    withheld
      ? "Protected records were withheld before reading. Continue with the returned cursor; do not infer their contents."
      : "",
    peerQzoneReminder ? PEER_QZONE_NOTICE : "",
  ].filter(Boolean);
  return {
    ...page,
    items,
    ...(diaries ? { diaries } : {}),
    ...(withheld ? { withheld } : {}),
    ...(notices.length ? { notice: notices.join(" ") } : {}),
  };
}
