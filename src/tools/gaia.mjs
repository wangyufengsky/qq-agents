// @ts-check
import {
  currentWorldExperience,
  offerWorldExperience,
} from "../gaia/experience.mjs";
import {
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
  if (name === "gaia_observe") {
    const view = runtime.gaia.observeFor(ctx.agentId, ctx);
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
