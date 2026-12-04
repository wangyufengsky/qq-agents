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

/** Collect server-recorded provenance IDs attached to a media metadata record.
 * @param {any} meta @returns {string[]} */
function avatarSourceIds(meta) {
  return [
    meta?.id,
    meta?.sourceEventId,
    meta?.eventId,
    meta?.appRecordId,
    ...(Array.isArray(meta?.sources) ? meta.sources : []).flatMap(
      (/** @type {any} */ s) => [s?.eventId, s?.sourceEventId, s?.recordId],
    ),
  ].filter((id) => typeof id === "string");
}

/** Verify whether a media record comes from a server-recorded independent public
 * App observation (origin === "app-browser", no chat source/evidence, allowed by
 * recallBoundary and unrestricted).
 * @param {any} runtime @param {any} ctx @param {any} meta */
function isVerifiedPublicAppMedia(runtime, ctx, meta) {
  if (meta?.kind !== "app-image" || typeof meta.appRecordId !== "string")
    return false;
  const row = runtime.memory.db
    .prepare(
      "SELECT * FROM events WHERE agent_id=? AND id=? AND kind='app.observation'",
    )
    .get(ctx.agentId, meta.appRecordId);
  if (!row) return false;
  const payload = JSON.parse(row.payload || "{}");
  const app = payload.app;
  if (
    !app ||
    app.origin !== "app-browser" ||
    app.source ||
    (Array.isArray(app.evidence) && app.evidence.length > 0)
  )
    return false;
  if (
    !recallBoundary(runtime, ctx).allowed({
      id: row.id,
      conversation: row.conversation,
      payload,
    })
  )
    return false;
  return !restrictedSources(runtime, ctx, {
    ids: [row.id],
    allowPrivateRepositoryInContext: false,
  }).restricted;
}

/** Build the exact-image disclosure request and deterministic requestId bound to
 * agentId, public-avatar action, mediaId, content sha256, and sorted sources.
 * @param {string} agentId @param {string} mediaId @param {string} sha256 @param {string[]} records */
function avatarDisclosureBinding(agentId, mediaId, sha256, records) {
  const sorted = [...new Set(records)].sort();
  const request = {
    tool: "qq_profile_update",
    args: {
      action: "public-avatar",
      agentId,
      mediaId,
      sha256,
      sources: sorted,
    },
  };
  const requestId = createHash("sha256")
    .update(stable({ request, records: sorted }))
    .digest("hex");
  return { records: sorted, request, requestId };
}

/** Validate full public-avatar authorization on a freshly read media object and bytes:
 * - recall boundary + room-scene sharing permission
 * - trusted QQ recall notice / self-recall / deleted tombstone checks on source events
 * - direct and recursive protected operations / private repositories / social-private sources
 * - server-verified independent public App images vs chat-audience / mixed / unknown-origin media
 * - exact-image disclosure grant bound to (agentId, public-avatar, mediaId, sha256, sources).
 * @param {any} runtime @param {any} ctx @param {any} meta @param {Buffer} image */
function assertAvatarAuthorized(runtime, ctx, meta, image) {
  if (!meta) throw Error("MEDIA_NOT_FOUND");
  if (!AVATAR_TYPES.has(meta.mimeType)) throw Error("PROFILE_AVATAR_INVALID");
  if (image.length > AVATAR_MAX_BYTES) throw Error("IMAGE_TOO_LARGE");
  recallBoundary(runtime, ctx).assert(meta);
  assertHomeSceneMedia(runtime, ctx, meta, { sharing: true });

  const db = runtime.memory.db;
  const eventLookup = db.prepare(
    "SELECT * FROM events WHERE agent_id=? AND id=?",
  );
  // Enforce QQ recall notices and tombstones on every referenced source event
  // both at preflight and right before transport upload.
  const referencedEventIds = [
    ...new Set(
      [
        meta.sourceEventId,
        meta.eventId,
        ...(Array.isArray(meta.sources) ? meta.sources : []).flatMap(
          (/** @type {any} */ s) => [s?.eventId, s?.sourceEventId],
        ),
      ].filter((id) => typeof id === "string"),
    ),
  ];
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
    recallBoundary(runtime, ctx).assert({
      id: row.id,
      conversation: row.conversation,
      payload,
    });
  }

  const restricted = restrictedSources(runtime, ctx, {
    ids: avatarSourceIds(meta),
    allowPrivateRepositoryInContext: false,
  });
  const social = [
    ...new Set([
      ...socialRecordSources(meta),
      ...restricted.protectedSocialSources,
    ]),
  ];
  if (social.length) {
    for (const marker of social) ctx.privateRead.add(marker);
    ctx.persistTaint?.();
    throw Error("SOCIAL_SOURCE_DENIED");
  }
  const sha256 = createHash("sha256").update(image).digest("hex");
  const protectedRecords = [
    ...(meta.protectedRepositories || []).map((/** @type {string} */ r) =>
      githubMarker(String(r).toLowerCase()),
    ),
    ...restricted.protectedRepositories.map(githubMarker),
    ...restricted.operationIds,
    ...(meta.protectedOperations && !restricted.operationIds.length
      ? [`operations:media:${meta.id}`]
      : []),
  ];
  if (protectedRecords.length) {
    const binding = avatarDisclosureBinding(
      ctx.agentId,
      meta.id,
      sha256,
      protectedRecords,
    );
    if (!ctx.externalGrants?.has(binding.requestId)) {
      runtime.requestDisclosure(ctx, {
        reason: "external-service",
        records: binding.records,
        requestId: binding.requestId,
        request: binding.request,
      });
      throw Error("PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED");
    }
  }

  const verifiedPublicApp = isVerifiedPublicAppMedia(runtime, ctx, meta);
  const entries = [
    ...(Array.isArray(meta.sources) ? meta.sources : []),
    ...(meta.conversation || meta.sourceEventId || meta.eventId
      ? [
          {
            conversation: meta.conversation,
            eventId: meta.sourceEventId || meta.eventId || null,
            type: meta.sourceType,
          },
        ]
      : []),
  ];
  const restrictedIds = [];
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
    // Independent public App images saved via formal app_image only carry web /
    // app-image provenance without any chat attachment event or qq-attachment kind.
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
  // fail closed rather than being treated as public.
  const hasVerifiedOrigin =
    entries.length > 0 ||
    meta.homeScene !== undefined ||
    meta.gardenSnapshot === true ||
    Boolean(meta.generatedBy) ||
    Boolean(meta.officialId) ||
    verifiedPublicApp;
  if (!hasVerifiedOrigin && meta.id) restrictedIds.push(meta.id);

  if (!restrictedIds.length) return;
  const binding = avatarDisclosureBinding(
    ctx.agentId,
    meta.id,
    sha256,
    restrictedIds,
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
