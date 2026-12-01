// @ts-check

const unavailable = new Set([
  "AGENT_PAUSED_OR_EXPIRED",
  "AUDIENCE_DENIED",
  "IDENTITY_DENIED",
  "PAUSED",
  "SOCIAL_DISABLED",
]);

/**
 * These are requests for the existing protected social turn. The social
 * service still decides admission, identity generation, consent and visits.
 * @param {any} runtime @param {any} ctx
 */
export function societyVisitAffordances(runtime, ctx) {
  if (ctx?.conversation !== "@subject" || ctx.intentOnly || ctx.scheduleRunId)
    return [];
  try {
    const actor = runtime.assertActive(ctx);
    if (
      !runtime.toolsFor(actor, ctx.conversation).includes("home_social_process")
    )
      return [];
    const available = runtime.socialRuntime.capabilities(ctx, {});
    if (!available.backend?.supported) return [];
    const peers = new Set(runtime.config.gaia.avatarRoles);
    const social = runtime.home.social;
    const actorGeneration = social.identity(actor.id).generation;
    return [
      ...available.targets
        .filter((/** @type {{agentId:string}} */ item) => {
          if (!peers.has(item.agentId)) return false;
          try {
            social.assertPair(
              actorGeneration,
              social.identity(item.agentId).generation,
            );
            return true;
          } catch (error) {
            if (error instanceof Error && unavailable.has(error.message))
              return false;
            throw error;
          }
        })
        .map((/** @type {{agentId:string}} */ item) => ({
          targetKind: "compose",
          target: item.agentId,
        })),
      ...[...available.pendingTargets, ...available.activeTargets].map(
        (/** @type {{kind:string,id:string}} */ item) => ({
          targetKind: item.kind,
          target: item.id,
        }),
      ),
    ].map((offer) => ({ action: "process-visit", ...offer }));
  } catch (error) {
    if (error instanceof Error && unavailable.has(error.message)) return [];
    throw error;
  }
}

/** @param {any} runtime @param {any} ctx
 * @param {{requestId:string,targetKind:"compose"|"invitation"|"visit",target:string}} args
 */
export function queueSocietyVisit(runtime, ctx, args) {
  runtime.assertActive(ctx);
  if (ctx.conversation !== "@subject" || ctx.intentOnly || ctx.scheduleRunId)
    throw Error("TOOL_DISABLED");
  runtime.assertSafeOutput(ctx, args.requestId);
  if (
    args.targetKind === "compose" &&
    !runtime.config.gaia.avatarRoles.includes(args.target)
  )
    throw Error("GAIA_TARGET_UNAVAILABLE");
  return runtime.executeTool(ctx, "home_social_process", {
    requestId: args.requestId,
    target: { kind: args.targetKind, id: args.target },
  });
}
