// @ts-check
import { createHash } from "node:crypto";
import { assertMessageAccount } from "../memory/message-ids.mjs";
import { hasRecallNotice, recallAnnotation } from "../memory/recalls.mjs";
import { taintMedia } from "../tools/legacy.mjs";
import { SUBJECT } from "./conversation-names.mjs";
import { inSilence } from "./config.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { restrictedSources } from "./protected-mind.mjs";
import { socialRecordSources } from "./social-protection.mjs";
import { githubMarker } from "../github/policy.mjs";
import { assertHomeSceneMedia } from "../home/scene-media.mjs";

const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
const AVATAR_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

/** Deterministic JSON serializer for exact-image disclosure request IDs.
 * @param {any} value @returns {any} */
function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  return value && typeof value === "object"
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, sortValue(value[k])]),
      )
    : value;
}

/** @param {any} value */
const stable = (value) => JSON.stringify(sortValue(value));

/** The account profile is public, so besides the role's own free time only an
 * owner's private chat may change it; no other chat can talk the role into it.
 * @param {any} agent @param {string} conversation
 */
export function profileConversation(agent, conversation) {
  return (
    conversation === SUBJECT ||
    (agent.ownerIds || []).some(
      (/** @type {string} */ id) => conversation === `private:${id}`,
    )
  );
}

/** @param {any} runtime @param {any} ctx */
function active(runtime, ctx) {
  const a = runtime.assertActive(ctx);
  if (!a.behavior.actions?.profile || !profileConversation(a, ctx.conversation))
    throw Error("TOOL_DISABLED");
  if (runtime.protectedWork?.context(ctx))
    throw Error("PROTECTED_WORK_OUTBOUND_DENIED");
  // A proactive intent or scheduled run would settle on this action instead of
  // the message it was created for.
  if (ctx.activeIntentId || ctx.intentOnly || ctx.scheduleRunId)
    throw Error("PROFILE_ORDINARY_TURN_REQUIRED");
  // Free-time review may run in quiet hours; a public account change must
  // honor them like chat output does. Pause and isolation already end the turn.
  if (ctx.conversation === SUBJECT && inSilence(a, runtime.clock()))
    throw Error("QUIET_HOURS");
  return a;
}

/** @param {any} runtime @param {any} ctx */
export async function readProfile(runtime, ctx) {
  const a = active(runtime, ctx),
    connection = runtime.connection(a.connectionId);
  assertMessageAccount(
    runtime.memory.bind(a.id),
    a.connectionId,
    connection.accountId,
  );
  const transport = runtime.transports.get(a.connectionId);
  if (!transport?.connected) throw Error("QQ_NOT_CONNECTED");
  if (typeof transport.profile !== "function")
    throw Error("PROFILE_UNSUPPORTED");
  return { accountId: connection.accountId, ...(await transport.profile()) };
}

/** Build the exact-image disclosure request and deterministic requestId bound to
 * agentId, public-avatar action, mediaId, content sha256, and the FULL sorted,
 * deduplicated server provenance set (including media/file sources, App
 * observations, public ancestors, and restricted chat/protected sources).
 * @param {string} agentId @param {string} mediaId @param {string} sha256
 * @param {string[]} requiredRecords @param {string[]} allSources */
function avatarDisclosureBinding(
  agentId,
  mediaId,
  sha256,
  requiredRecords,
  allSources,
) {
  const sortedRecords = [...new Set(requiredRecords)].sort();
  const sortedSources = [...new Set([...allSources, ...sortedRecords])].sort();
  const request = {
    tool: "qq_profile_update",
    args: {
      action: "public-avatar",
      agentId,
      mediaId,
      sha256,
      sources: sortedSources,
    },
  };
  const requestId = createHash("sha256")
    .update(stable({ request, records: sortedRecords }))
    .digest("hex");
  return { records: sortedRecords, request, requestId };
}

/** Check whether an App observation chain (including continuation evidence links)
 * consists exclusively of verifiable public app-browser records with no chat
 * ancestors, no missing parents, and no protected sources.
 * @param {any} runtime @param {any} ctx @param {string} rootAppId */
export function isPublicAppObservationChain(runtime, ctx, rootAppId) {
  if (typeof rootAppId !== "string" || !rootAppId) return false;
  const db = runtime.memory.db;
  const eventLookup = db.prepare(
    "SELECT * FROM events WHERE agent_id=? AND id=?",
  );
  const visited = new Set();
  const queue = [rootAppId];
  const boundary = recallBoundary(runtime, ctx);
  while (queue.length) {
    const id = queue.pop();
    if (typeof id !== "string" || visited.has(id)) continue;
    visited.add(id);
    const row = eventLookup.get(ctx.agentId, id);
    if (!row || row.kind !== "app.observation") return false;
    const payload = JSON.parse(row.payload || "{}");
    const app = payload.app;
    if (!app || app.origin !== "app-browser" || app.source) return false;
    if (
      row.status === "recalled" ||
      row.status === "deleted" ||
      payload.recalled ||
      !boundary.allowed({
        id: row.id,
        conversation: row.conversation,
        payload,
      })
    )
      return false;
    if (
      restrictedSources(runtime, ctx, {
        ids: [row.id],
        allowPrivateRepositoryInContext: false,
      }).restricted
    )
      return false;
    const parents = [
      ...(Array.isArray(app.evidence) ? app.evidence : []),
      ...(Array.isArray(payload.evidence) ? payload.evidence : []),
    ];
    for (const parentId of parents) {
      if (typeof parentId !== "string") return false;
      if (!visited.has(parentId)) queue.push(parentId);
    }
  }
  return visited.size > 0;
}

/** Single live full-provenance resolver shared by preflight, exact-image grant
 * binding, and pre-upload deliver validation.
 * Recursively expands:
 * - latest media metadata (sources[] and legacy top-level fields)
 * - latest underlying FileStore metadata (when fileId is present)
 * - live App observation chains (app.source and app.evidence / payload.evidence)
 *   all the way to every chat event and public parent App record.
 * @param {any} runtime @param {any} ctx @param {any} meta */
function resolveAvatarProvenance(runtime, ctx, meta) {
  const db = runtime.memory.db;
  const eventLookup = db.prepare(
    "SELECT * FROM events WHERE agent_id=? AND id=?",
  );
  const boundary = recallBoundary(runtime, ctx);

  /** @type {Set<string>} */
  const linkedFileIds = new Set(
    [
      meta.fileId,
      ...(Array.isArray(meta.fileIds) ? meta.fileIds : []),
      ...(Array.isArray(meta.sources)
        ? meta.sources.map((/** @type {any} */ s) => s?.fileId)
        : []),
    ].filter((id) => typeof id === "string" && id.length > 0),
  );
  /** @type {any[]} */
  const fileMetas = [];
  if (runtime.files) {
    for (const fileId of linkedFileIds) {
      let fm = null;
      try {
        fm = runtime.files.metadata(ctx.agentId, fileId);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code === "FILE_REMOVED_PROTECTED" || code === "FILE_ACCESS_DENIED")
          throw Error("RECALL_SOURCE_NOT_ALLOWED", { cause: error });
        if (code !== "FILE_NOT_FOUND") throw error;
      }
      if (fm) {
        boundary.assert(fm);
        fileMetas.push(fm);
      }
    }
  }

  const hasStructuredSources =
    Array.isArray(meta.sources) && meta.sources.length > 0;
  const entries = [
    ...(hasStructuredSources
      ? meta.sources
      : meta.conversation || meta.sourceEventId || meta.eventId
        ? [
            {
              ...(meta.conversation !== undefined
                ? { conversation: meta.conversation }
                : {}),
              eventId: meta.sourceEventId || meta.eventId || null,
              ...(meta.sourceType !== undefined
                ? { type: meta.sourceType }
                : {}),
              ...(meta.sourceIndex !== undefined
                ? { index: meta.sourceIndex }
                : {}),
              ...(meta.fileId ? { fileId: meta.fileId } : {}),
            },
          ]
        : []),
    ...fileMetas.flatMap((fm) => (Array.isArray(fm.sources) ? fm.sources : [])),
  ];

  /** @type {Set<string>} */
  const referencedEventIds = new Set();
  /** @type {Set<string>} */
  const allSourceIds = new Set();
  if (typeof meta.id === "string") allSourceIds.add(meta.id);
  for (const fileId of linkedFileIds) allSourceIds.add(`file:${fileId}`);
  if (typeof meta.sourceEventId === "string") {
    referencedEventIds.add(meta.sourceEventId);
    allSourceIds.add(meta.sourceEventId);
  }
  if (typeof meta.eventId === "string") {
    referencedEventIds.add(meta.eventId);
    allSourceIds.add(meta.eventId);
  }

  /** @type {string[]} */
  const appQueue = [];
  for (const appId of [
    meta.appRecordId,
    ...(Array.isArray(meta.appRecordIds) ? meta.appRecordIds : []),
  ]) {
    if (typeof appId === "string" && appId) {
      appQueue.push(appId);
      allSourceIds.add(appId);
    }
  }
  for (const source of entries) {
    if (!source || typeof source !== "object") continue;
    const attachmentIdx = source.index ?? source.attachmentIndex ?? undefined;
    const attachmentKind = source.type || source.kind || "";
    for (const id of [source.eventId, source.sourceEventId]) {
      if (typeof id === "string") {
        referencedEventIds.add(id);
        allSourceIds.add(id);
        if (
          typeof attachmentKind === "string" &&
          attachmentKind.length > 0 &&
          Number.isInteger(attachmentIdx) &&
          attachmentIdx >= 0
        )
          allSourceIds.add(`${id}#${attachmentKind}:${attachmentIdx}`);
      }
    }
    if (typeof source.fileId === "string" && source.fileId)
      allSourceIds.add(`file:${source.fileId}`);
    for (const appId of [source.appRecordId, source.recordId]) {
      if (typeof appId === "string") {
        appQueue.push(appId);
        allSourceIds.add(appId);
      }
    }
  }

  // Recursively walk all referenced App observations with cycle detection so
  // both public continuation chains and chat-derived / broken App ancestors
  // are resolved identically across preflight, approval binding, and validate.
  /** @type {Set<string>} */
  const visitedApps = new Set();
  /** @type {Set<string>} */
  const appDerivedChatIds = new Set();
  let appChainValidPublic = appQueue.length > 0;
  let brokenAppAncestor = false;
  while (appQueue.length) {
    const appId = appQueue.pop();
    if (typeof appId !== "string" || visitedApps.has(appId)) continue;
    visitedApps.add(appId);
    allSourceIds.add(appId);
    const row = eventLookup.get(ctx.agentId, appId);
    if (!row || row.kind !== "app.observation") {
      appChainValidPublic = false;
      brokenAppAncestor = true;
      appDerivedChatIds.add(appId);
      if (row) referencedEventIds.add(row.id);
      continue;
    }
    referencedEventIds.add(row.id);
    const payload = JSON.parse(row.payload || "{}");
    const app = payload.app;
    if (!app || app.origin !== "app-browser") appChainValidPublic = false;
    if (app?.source) {
      appChainValidPublic = false;
      if (typeof app.source.eventId === "string") {
        referencedEventIds.add(app.source.eventId);
        allSourceIds.add(app.source.eventId);
        appDerivedChatIds.add(app.source.eventId);
      } else {
        appDerivedChatIds.add(row.id);
      }
    }
    const parents = [
      ...(Array.isArray(app?.evidence) ? app.evidence : []),
      ...(Array.isArray(payload.evidence) ? payload.evidence : []),
    ];
    for (const parentId of parents) {
      if (typeof parentId !== "string") {
        appChainValidPublic = false;
        brokenAppAncestor = true;
        continue;
      }
      allSourceIds.add(parentId);
      const parentRow = eventLookup.get(ctx.agentId, parentId);
      if (!parentRow) {
        appChainValidPublic = false;
        brokenAppAncestor = true;
        appDerivedChatIds.add(parentId);
        continue;
      }
      if (parentRow.kind === "app.observation") {
        if (!visitedApps.has(parentId)) appQueue.push(parentId);
      } else {
        appChainValidPublic = false;
        referencedEventIds.add(parentRow.id);
        appDerivedChatIds.add(parentRow.id);
      }
    }
  }

  // Enforce recall notices, tombstones, and recallBoundary on EVERY resolved
  // event BEFORE checking any existing disclosure grants.
  for (const eventId of referencedEventIds) {
    const row = eventLookup.get(ctx.agentId, eventId);
    if (!row) continue;
    const payload = JSON.parse(row.payload || "{}");
    if (
      row.status === "recalled" ||
      row.status === "deleted" ||
      payload.recalled ||
      recallAnnotation(db, ctx.agentId, row.id).recalled ||
      (row.kind === "message.received" &&
        row.message_id &&
        hasRecallNotice(db, row))
    )
      throw Error("RECALL_SOURCE_NOT_ALLOWED");
    boundary.assert({
      id: row.id,
      conversation: row.conversation,
      payload,
    });
  }

  const restricted = restrictedSources(runtime, ctx, {
    ids: allSourceIds,
    allowPrivateRepositoryInContext: false,
  });
  const social = [
    ...new Set([
      ...socialRecordSources(meta),
      ...fileMetas.flatMap((fm) => socialRecordSources(fm)),
      ...restricted.protectedSocialSources,
    ]),
  ];
  if (social.length) {
    for (const marker of social) ctx.privateRead.add(marker);
    ctx.persistTaint?.();
    throw Error("SOCIAL_SOURCE_DENIED");
  }

  const protectedRecords = [
    ...(meta.protectedRepositories || []).map((/** @type {string} */ r) =>
      githubMarker(String(r).toLowerCase()),
    ),
    ...fileMetas.flatMap((fm) =>
      (fm.protectedRepositories || []).map((/** @type {string} */ r) =>
        githubMarker(String(r).toLowerCase()),
      ),
    ),
    ...restricted.protectedRepositories.map(githubMarker),
    ...restricted.operationIds,
    ...((meta.protectedOperations ||
      fileMetas.some((fm) => fm.protectedOperations)) &&
    !restricted.operationIds.length
      ? [`operations:media:${meta.id}`]
      : []),
  ];

  const verifiedPublicApp =
    meta.kind === "app-image" &&
    typeof meta.appRecordId === "string" &&
    visitedApps.size > 0 &&
    appChainValidPublic &&
    !brokenAppAncestor &&
    !protectedRecords.length;

  /** @type {string[]} */
  const restrictedIds = [...protectedRecords, ...appDerivedChatIds];
  for (const source of entries) {
    if (!source || typeof source !== "object") continue;
    const eventId = source.eventId || source.sourceEventId || null;
    // Generated images, external tool outputs, garden snapshots and official QQ
    // stickers without a chat event ID are non-chat public-origin artifacts.
    const nonChatArtifact =
      !eventId &&
      (["generated-image", "external-tool-result"].includes(source.type) ||
        meta.gardenSnapshot === true ||
        Boolean(meta.officialId));
    if (nonChatArtifact) continue;
    // Verified all-public App images (including public continuation chains)
    // only carry web / app-image provenance without any chat attachment entry.
    const verifiedAppEntry =
      verifiedPublicApp &&
      !eventId &&
      (source.kind === "web" ||
        ["app-image", "saved-file-image"].includes(source.type));
    if (verifiedAppEntry) continue;
    let conv =
      typeof source.conversation === "string" ? source.conversation : "";
    if (!conv && typeof eventId === "string") {
      conv = eventLookup.get(ctx.agentId, eventId)?.conversation || "";
    }
    const isChatAudience =
      conv.startsWith("private:") ||
      conv.startsWith("group:") ||
      source.kind === "qq-attachment" ||
      (!conv && typeof eventId === "string");
    if (isChatAudience) {
      const id = eventId || meta.id;
      if (id) restrictedIds.push(id);
    }
  }
  // Legacy records with no provenance entries and no verified public-origin marker
  // (or broken App chains) fail closed rather than being treated as public.
  const hasVerifiedOrigin =
    entries.length > 0 ||
    meta.homeScene !== undefined ||
    meta.gardenSnapshot === true ||
    Boolean(meta.generatedBy) ||
    Boolean(meta.officialId) ||
    verifiedPublicApp;
  if ((!hasVerifiedOrigin || brokenAppAncestor) && meta.id)
    restrictedIds.push(meta.id);

  return {
    requiredRecords: [...new Set(restrictedIds)].sort(),
    boundSources: [...new Set([...allSourceIds, ...restrictedIds])].sort(),
  };
}

/** Validate full public-avatar authorization on a freshly read media object and bytes:
 * - recall boundary + room-scene sharing permission
 * - single live full-provenance resolution across media store, file store, and App chains
 * - trusted QQ recall / tombstone precedence over any existing disclosure grant
 * - exact-image disclosure grant bound to (agentId, public-avatar, mediaId, sha256, full resolved provenance).
 * @param {any} runtime @param {any} ctx @param {any} meta @param {Buffer} image */
function assertAvatarAuthorized(runtime, ctx, meta, image) {
  if (!meta) throw Error("MEDIA_NOT_FOUND");
  if (!AVATAR_TYPES.has(meta.mimeType)) throw Error("PROFILE_AVATAR_INVALID");
  if (image.length > AVATAR_MAX_BYTES) throw Error("IMAGE_TOO_LARGE");
  recallBoundary(runtime, ctx).assert(meta);
  assertHomeSceneMedia(runtime, ctx, meta, { sharing: true });

  const { requiredRecords, boundSources } = resolveAvatarProvenance(
    runtime,
    ctx,
    meta,
  );
  if (!requiredRecords.length) return;
  const sha256 = createHash("sha256").update(image).digest("hex");
  const binding = avatarDisclosureBinding(
    ctx.agentId,
    meta.id,
    sha256,
    requiredRecords,
    boundSources,
  );
  if (ctx.externalGrants?.has(binding.requestId)) return;
  runtime.requestDisclosure(ctx, {
    reason: "external-service",
    records: binding.records,
    requestId: binding.requestId,
    request: binding.request,
  });
  throw Error("PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED");
}

/** @param {any} runtime @param {any} ctx @param {{requestId: string, nickname?: string, signature?: string, mediaId?: string}} args */
export async function updateProfile(runtime, ctx, args) {
  const a = active(runtime, ctx);
  const field =
    args.nickname !== undefined
      ? "nickname"
      : args.signature !== undefined
        ? "signature"
        : "avatar";
  /** @type {Buffer | undefined} */
  let image;
  /** @type {any} */
  let avatarMeta;
  let body, detail;
  if (field === "avatar") {
    avatarMeta = runtime.media.metadata(a.id, args.mediaId);
    if (!avatarMeta) throw Error("MEDIA_NOT_FOUND");
    if (!AVATAR_TYPES.has(avatarMeta.mimeType))
      throw Error("PROFILE_AVATAR_INVALID");
    image = Buffer.from(runtime.media.read(a.id, args.mediaId).data, "base64");
    assertAvatarAuthorized(runtime, ctx, avatarMeta, image);
    taintMedia(ctx, avatarMeta);
    body = "[更换头像]";
    detail = { profileMediaId: args.mediaId };
  } else {
    const value = /** @type {string} */ (args[field]);
    body = `[修改${field === "nickname" ? "昵称" : "签名"}] ${value}`;
    detail = { profileValue: value };
  }
  // Public profile updates still block genuinely protected sources (operations,
  // private repositories, social-private, protected work), and chat-audience
  // avatar attachments are validated directly on the selected media object.
  runtime.assertDisclosure(ctx, { external: true });
  const actionBudget = {
    kind: "profile",
    maxPerDay: a.behavior.actions.profileMaxPerDay,
    errorCode: "PROFILE_RATE_LIMITED",
  };
  try {
    return await runtime.deliver(ctx, {
      requestId: args.requestId,
      intent: { kind: "profile", field, ...detail },
      body,
      metadata: { profileField: field, ...detail },
      action: true,
      actionBudget,
      validate: () => {
        runtime.assertDisclosure(ctx, { external: true });
        if (field === "avatar") {
          const latest = runtime.media.metadata(a.id, args.mediaId);
          if (!latest) throw Error("MEDIA_NOT_FOUND");
          const latestImage = Buffer.from(
            runtime.media.read(a.id, args.mediaId).data,
            "base64",
          );
          assertAvatarAuthorized(runtime, ctx, latest, latestImage);
          image = latestImage;
        }
        actionBudget.maxPerDay = active(
          runtime,
          ctx,
        ).behavior.actions.profileMaxPerDay;
        if (
          typeof runtime.transports.get(a.connectionId)?.updateProfile !==
          "function"
        )
          throw Error("PROFILE_UNSUPPORTED");
        // An unconfirmed change may already be live; a new request ID must not
        // stack another change of the same field on top before it is reconciled.
        const pending = runtime.memory
          .bind(a.id)
          .db.prepare(
            `SELECT 1 FROM events e JOIN deliveries d ON d.agent_id=e.agent_id AND d.request_id=json_extract(e.payload,'$.requestId') WHERE e.agent_id=? AND e.kind='message.send-attempt' AND json_extract(e.payload,'$.actionKind')='profile' AND json_extract(e.payload,'$.profileField')=? AND d.status IN ('pending','unknown') LIMIT 1`,
          )
          .get(a.id, field);
        if (pending) throw Error("PROFILE_UPDATE_UNCONFIRMED");
      },
      send: (/** @type {any} */ transport) =>
        transport.updateProfile(
          field === "avatar"
            ? { image }
            : { [field]: /** @type {string} */ (args[field]) },
        ),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "DELIVERY_FAILED" &&
      /** @type {any} */ (error.cause)?.reason === "ACTION_UNSUPPORTED"
    )
      throw Error("PROFILE_UNSUPPORTED", { cause: error });
    throw error;
  }
}
