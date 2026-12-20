import { z } from "zod";
import { WORLD } from "../core/world-scope.mjs";
import { projectWorkTask } from "../core/project-work.mjs";

export const projectWorkDefinitions = {
  project_work: [
    "派发、查看或停止该角色的个人项目工作。已准入 QQ 群聊和私聊、主人格、世界会话及管理台都能派活。群友、非管理员私聊、主人格和会话自主发起共用角色每日额度；管理台及管理员当轮真实来信或世界现场发言发起的任务免额度。混合发言时默认按普通额度；查看和停止无需来信或额度。submit 提供 projectId、instruction、requestId，可选 inputs 或 parentRunId。主人格或世界有 gaia_act 时，想改作允许复用的公开网页，可在 submit 带 remix:{id,version}，取得该版文件副本，说明希望改什么并把新产物写到输入目录之外，沿用原工作额度。status 可查看最新工作单的阶段、最近活动时间及截止时间；连接恢复中无需再派单。每单最多运行 60 分钟。项目各入口共用目录和历史。产物是角色文件库中的普通文件，按用户意图可用 qq_send_file 交付。主人格或世界有 gaia_act 时，status 可给出已登记 HTML 的 webPreview，复制 draft，按 needs 补齐后用 gaia_act 加新 requestId 预览。entry 单列，files 只选愿意公开的其他文件，用 web.preview 核对公开范围。",
    z.discriminatedUnion("action", [
      projectWorkTask.extend({
        action: z.literal("submit"),
        sourceEventId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "可选，仅在本轮同时有管理员与他人发言且任务确由管理员发起需要走免限额时填写，其余场景留空",
          ),
      }),
      z.strictObject({ action: z.literal("status"), projectId: z.uuid() }),
      z.strictObject({
        action: z.literal("stop"),
        projectId: z.uuid(),
        workId: z.uuid(),
      }),
    ]),
  ],
};

export function projectWorkTool(
  runtime,
  ctx,
  _tool,
  { action, sourceEventId, ...input },
) {
  const service = runtime.projectWork;
  const request = { submit: action === "submit", sourceEventId };
  const origin =
    ctx.conversation === "@subject"
      ? service.subjectOrigin(ctx)
      : ctx.conversation === WORLD
        ? service.worldOrigin(ctx, request)
        : service.qqOrigin(ctx, request);
  if (action === "submit") return service.submit(origin, input);
  if (action === "stop")
    return service.stop(origin, input.projectId, input.workId);
  return service.view(origin, input.projectId);
}
