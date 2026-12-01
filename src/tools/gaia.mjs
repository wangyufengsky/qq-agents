// @ts-check
import {
  currentWorldExperience,
  offerWorldExperience,
} from "../gaia/experience.mjs";
import { societyCommandSchema } from "../gaia/society-protocol.mjs";
import { societyVisitActionSchema } from "./gaia-social-visits.mjs";
import {
  gaiaObservationSchema,
  gaiaToolAvailable,
  habitatCommandSchema,
} from "./gaia-definitions.mjs";

/** @typedef {import("zod").infer<typeof import("../core/config.mjs").configSchema>} Config */
/** @param {import("../core/runtime.mjs").Runtime} runtime @param {{agentId:string,conversation:string,desktopUnified?:boolean}} ctx @param {string} name @param {unknown} args */
export function gaiaTool(runtime, ctx, name, args) {
  const available = () =>
    gaiaToolAvailable(
      runtime.config.agents.find(
        (/** @type {Config["agents"][number]} */ { id }) => id === ctx.agentId,
      ),
      name,
      ctx.conversation,
      runtime.config,
      ctx.desktopUnified,
    );
  runtime.assertActive(ctx);
  if (!available()) throw Error("TOOL_DISABLED");
  if (
    args &&
    typeof args === "object" &&
    "requestId" in args &&
    typeof args.requestId === "string"
  )
    runtime.assertSafeOutput(ctx, args.requestId);
  const world = runtime.gaia.worldFor(ctx.agentId);
  if (
    name === "gaia_act" &&
    args &&
    typeof args === "object" &&
    "action" in args &&
    args.action === "use-service"
  )
    return runtime.gaia.useService(ctx, habitatCommandSchema.parse(args));
  if (name === "gaia_act") {
    const visit = societyVisitActionSchema.safeParse(args);
    if (visit.success) return runtime.gaia.processSocietyVisit(ctx, visit.data);
    const social = societyCommandSchema.safeParse(args);
    if (social.success)
      return societyOutput(
        runtime,
        ctx,
        name,
        runtime.gaia.societyActFor(ctx.agentId, social.data),
        available,
      );
  }
  if (name === "gaia_observe") {
    const { itemAfter } = gaiaObservationSchema.parse(args);
    const view = runtime.gaia.observeFor(ctx.agentId, ctx, itemAfter);
    return offerWorldExperience(runtime, ctx, name, view, () => {
      try {
        runtime.assertActive(ctx);
        return available() && runtime.gaia.sameLocalVisibility(ctx, view);
      } catch {
        return false;
      }
    });
  }
  if (
    name === "gaia_act" &&
    args &&
    typeof args === "object" &&
    "action" in args &&
    (args.action === "set-moisture" || args.action === "start-care") &&
    runtime.home.garden.initialized()
  )
    throw Error("GAIA_TARGET_UNAVAILABLE");
  if (name === "gaia_action_status") {
    const { requestId } = /** @type {{requestId:string}} */ (args);
    const source = runtime.gaia.serviceStatus(ctx, requestId);
    if (source) return source;
    const social = runtime.gaia.societyStatus(ctx.agentId, requestId);
    if (social) return societyOutput(runtime, ctx, name, social, available);
  }
  const projection =
    name === "gaia_act"
      ? runtime.gaia.actFor(ctx.agentId, args)
      : world.actionStatus(
          ctx.agentId,
          /** @type {{requestId:string}} */ (args).requestId,
        );
  return offerWorldExperience(
    runtime,
    ctx,
    name,
    projection,
    () => available() && currentWorldExperience(runtime, ctx, name, projection),
  );
}

/** @param {import("../core/runtime.mjs").Runtime} runtime @param {{agentId:string}} ctx
 * @param {string} name @param {{requestId:string,eventSeq?:number}} result @param {()=>boolean} available */
function societyOutput(runtime, ctx, name, result, available) {
  const societyFact =
    typeof result.eventSeq === "number"
      ? runtime.gaia.societyEventsFor(ctx.agentId, result.eventSeq - 1, 1)
          .events[0]
      : undefined;
  const projection = societyFact ? { ...result, societyFact } : result;
  return offerWorldExperience(runtime, ctx, name, projection, () => {
    try {
      runtime.assertActive(ctx);
      return (
        available() &&
        Boolean(runtime.gaia.societyStatus(ctx.agentId, result.requestId))
      );
    } catch {
      return false;
    }
  });
}
