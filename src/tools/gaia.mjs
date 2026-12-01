// @ts-check
import { z } from "zod";
import { DESKTOP_CONVERSATION } from "../home/desktop-decision.mjs";
import {
  currentWorldExperience,
  offerWorldExperience,
} from "../gaia/experience.mjs";
import {
  HABITAT_OPERATIONS,
  habitatActionStatus,
  habitatStillVisible,
  useHabitatService,
} from "../gaia/habitat.mjs";
import { GAIA_TOOLS } from "./names.mjs";

const requestId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/)
  .describe("新行动使用新标识。回执丢失时用同一标识查询，不换标识重做。");
const target = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/)
  .describe("从观察、可供性或自己的活动回执取得的目标 ID。");
const expectedVersion = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER)
  .describe("可供性给出的当前版本。移动用化身版本，照料和改水分用对象版本。");
const actionFields = { requestId, target };

export const gaiaDefinitions = {
  gaia_observe: [
    "从自己化身的位置观察有限的模拟世界，包括可达出口、可见对象、版本、可供性和自己的活动。这里只观察模拟世界；services 是在该地点可用的真实小窝服务，operations 给出操作和参数规格。",
    z.object({}).strict(),
  ],
  gaia_act: [
    "提交模拟世界行动。先用 gaia_observe 获得可供性。move 的 target 是出口；set-moisture 提供对象 target、expectedVersion 和 moist；start-care 用对象 target 与 expectedVersion 开始有时长的照料；cancel 的 target 是你自己的活动 ID，无需版本。running 表示仍在进行；rejected 未执行行动。原生世界行动回执丢失时用 gaia_action_status 查询原 requestId。use-service 按 services 里的 target、version、operation 和参数操作在场服务，返回原服务结果，重试请沿用原 requestId 与参数。",
    z.discriminatedUnion("action", [
      z
        .object({ ...actionFields, action: z.literal("move"), expectedVersion })
        .strict(),
      z
        .object({
          ...actionFields,
          action: z.literal("set-moisture"),
          expectedVersion,
          moist: z.boolean(),
        })
        .strict(),
      z
        .object({
          ...actionFields,
          action: z.literal("start-care"),
          expectedVersion,
        })
        .strict(),
      z.object({ ...actionFields, action: z.literal("cancel") }).strict(),
      z
        .object({
          ...actionFields,
          action: z.literal("use-service"),
          expectedVersion,
          operation: z.enum(HABITAT_OPERATIONS),
          parameters: z.record(z.string(), z.unknown()),
        })
        .strict(),
    ]),
  ],
  gaia_action_status: [
    "用原 requestId 查询自己的模拟世界行动。running 等待结束；completed 已完成；canceled、interrupted、rejected 按各自回执处理。查询不重复执行行动。场所服务的写操作返回源确认；unknown 表示未确认，可在原地点沿用原请求再查或重试。",
    z.object({ requestId }).strict(),
  ],
};

/** @typedef {import("zod").infer<typeof import("../core/config.mjs").configSchema>} Config */
/** @param {Config["agents"][number]|undefined} agent @param {string} name @param {string | undefined} conversation @param {Pick<Config,"gaia"|"desktopHome"> | undefined} config */
export function gaiaToolAvailable(
  agent,
  name,
  conversation,
  config,
  desktopUnified = false,
) {
  if (!GAIA_TOOLS.includes(name)) return false;
  const policy = config?.gaia;
  if (
    !agent ||
    !policy?.enabled ||
    !policy.avatarRoles.includes(agent.id) ||
    !agent.tools.includes(name)
  )
    return false;
  if (conversation === DESKTOP_CONVERSATION)
    return (
      config?.desktopHome.enabled === true &&
      (desktopUnified || config.desktopHome.toolRoles.includes(agent.id))
    );
  return (
    conversation === "@subject" ||
    /^(group|private):\d+$/.test(conversation ?? "")
  );
}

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
    return useHabitatService(runtime, ctx, args);
  if (name === "gaia_observe") {
    const view = runtime.gaia.observeFor(ctx.agentId, ctx);
    return offerWorldExperience(runtime, ctx, name, view, () => {
      try {
        runtime.assertActive(ctx);
        return (
          available() &&
          habitatStillVisible(runtime.gaia.observeFor(ctx.agentId, ctx), view)
        );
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
    const source = habitatActionStatus(runtime, ctx, requestId);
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
