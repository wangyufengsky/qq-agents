// @ts-check
import { createHash } from "node:crypto";
import { knownErrorCodes } from "../core/error-codes.mjs";

/** Correlate retries without copying caller text.
 * @param {string} actor @param {string} key */
function reference(actor, key) {
  return createHash("sha256")
    .update(JSON.stringify([actor, key]))
    .digest("hex")
    .slice(0, 16);
}

/** Called only after successful tool validation. Keep structured outcomes,
 * never free text, raw handles, room names, project paths or whole responses.
 * @param {any} ctx @param {string} name @param {any} args @param {any} result */
export function gaiaOutcome(ctx, name, args, result) {
  if (
    (ctx.conversation !== "@world" && ctx.conversation !== "@subject") ||
    ctx.worldRestrictedRead
  )
    return;
  if (name === "gaia_observe") {
    // The selector fields below are enums in gaiaObservationSchema. A room
    // name or any other free-form field stays out of the evidence.
    const {
      detail,
      focus,
      section,
      websiteId,
      groupWorkId,
      gameId,
      commissionId,
      rowId,
    } = args ?? {};
    const target =
      websiteId ??
      groupWorkId ??
      gameId ??
      args?.gameDraft ??
      commissionId ??
      rowId ??
      args?.seriesId ??
      args?.history?.itemId;
    return {
      kind: "observe",
      ...(detail && { detail }),
      ...(focus && { focus }),
      ...(section && { section }),
      ...(target && { object: reference(ctx.agentId, target) }),
    };
  }
  if (name === "gaia_rest" && result?.status === "resting")
    return { choice: "rest" };
  const recheck = name === "gaia_action_status";
  if (!recheck && name !== "gaia_act") return;
  const { reason, eventSeq } = result ?? {};
  // Only gaia_act has a validated discriminant. A recheck never makes a decision.
  const action =
    !recheck && typeof args?.action === "string" ? args.action : undefined;
  const post = action === "astral.post";
  const target = result?.target ?? (post ? result?.bottle?.id : args?.target);
  const status = result?.status ?? (post ? result?.bottle?.status : undefined);
  const operation =
    (post && ["read", "books", "send", "claim"].includes(args.operation)) ||
    (action === "use-service" && args.operation === "garden_read")
      ? args.operation
      : undefined;
  let choice;
  if (status === "succeeded" && action) {
    if (action.endsWith(".defer")) choice = "defer";
    else if (action.endsWith(".leave")) choice = "leave";
    else if (action.endsWith(".withdraw")) choice = "withdraw";
    else if (
      action.endsWith(".respond") &&
      ["accept", "decline"].includes(args.decision)
    )
      choice = args.decision;
  }
  return {
    kind: recheck ? "recheck" : "action",
    ...(action && { action }),
    ...(operation && { operation }),
    ...(choice && { choice }),
    ...([
      "succeeded",
      "rejected",
      "pending",
      "unknown",
      "not_found",
      "running",
      "completed",
      "canceled",
      "interrupted",
      "ready",
      "sailing",
      "claimed",
    ].includes(status) && { status }),
    ...(result?.withdrawn === true && { withdrawn: true }),
    ...(knownErrorCodes.has(reason) && { reason }),
    ...(Number.isSafeInteger(eventSeq) && { eventSeq }),
    ...(typeof args?.requestId === "string" && {
      request: reference(ctx.agentId, args.requestId),
    }),
    ...(typeof target === "string" && {
      object: reference(ctx.agentId, target),
    }),
  };
}

/** An encoded reply describes what fit the transport, not what a resident read.
 * @param {any} meta @param {any} value @param {number} bytes @param {string|undefined} cause */
export function encodedGaia(meta, value, bytes, cause) {
  if (!meta) return;
  let form;
  if (value?.status === "withheld") form = "withheld";
  else if (value?.more) form = "directory";
  else if (value?.format === "json" || value?.draft?.format === "json")
    form = "fragment";
  else if (
    value?.part ||
    value?.next ||
    value?.section ||
    value?.gamePart ||
    value?.society?.games?.[0]?.gamePart
  )
    form = "page";
  else if (meta.kind === "observe") form = cause ? "compact" : "view";
  else
    form =
      cause === "size" || value?.readPage || value?.readSelection
        ? "short-receipt"
        : "receipt";
  Object.assign(meta, { form, bytes, ...(cause && { cause }) });
  if (meta.kind !== "observe" || form === "withheld") return;
  const society = value?.society;
  const entries = [
    ...(value?.startHere ? ["startHere"] : []),
    ...(society?.starters?.length ? ["starters"] : []),
    ...(society?.availableActions?.some((/** @type {any} */ d) =>
      /\.(respond|defer|vote)$/.test(d.action),
    ) || value?.my?.groupDecisions?.length
      ? ["decisions"]
      : []),
    ...(value?.shelfConstruction || value?.seen?.shelfConstruction
      ? ["construction"]
      : []),
    ...(value?.seen?.websites?.length || society?.websites?.length
      ? ["websites"]
      : []),
    ...(value?.seen?.works?.length ||
    society?.items?.some((/** @type {any} */ i) => i.work)
      ? ["works"]
      : []),
  ];
  if (entries.length) meta.entries = entries;
}
