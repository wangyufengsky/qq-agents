import { z } from "zod";
import { WORLD } from "../core/world-scope.mjs";
import { projectWorkTask } from "../core/project-work.mjs";

const sourceEventId = z.string().min(1).max(200);
export const projectWorkDefinitions = {
  project_work: [
    "把本轮明确交代的工作交给个人项目执行器。submit 提供 projectId、instruction、requestId。主人私聊填写本轮可信来信的 sourceEventId，合并来信填 sourceEventIds。已开放的 QQ 群只接受获准操作者本轮单条直接来信，执行要求取该条来信原文。世界会话只接受当前现场管理员发言，sourceEventId 使用 heard: 后接事件序号，结果进居民私有收件箱。主人格在正式空闲回合可以自选一个启用工作的项目推进，省略 sourceEventId 并遵守预算。受限来源与已撤回原文不可派活。可提供获准 inputs 或用 parentRunId 续作。status 和 stop 只处理原入口工作，exitUnverified 时可用 stop 复核退场。QQ 文件按发起人的意图用 qq_send_file 和获准 fileId、name 交付；同内容不同名称分别登记。未知投递不可自动重发。",
    z.discriminatedUnion("action", [
      projectWorkTask.extend({
        action: z.literal("submit"),
        sourceEventId: sourceEventId.optional(),
        sourceEventIds: z.array(sourceEventId).max(10).optional(),
      }),
      z.strictObject({
        action: z.literal("status"),
        projectId: z.uuid(),
        sourceEventId: sourceEventId.optional(),
      }),
      z.strictObject({
        action: z.literal("stop"),
        projectId: z.uuid(),
        workId: z.uuid(),
        sourceEventId: sourceEventId.optional(),
      }),
    ]),
  ],
};

export function projectWorkTool(
  runtime,
  ctx,
  _tool,
  { action, sourceEventId, sourceEventIds, ...input },
) {
  const service = runtime.projectWork;
  const origin =
    ctx.conversation === "@subject"
      ? service.subjectOrigin(ctx)
      : ctx.conversation === WORLD
        ? service.worldOrigin(ctx, sourceEventId)
        : service.qqOrigin(ctx, sourceEventId, sourceEventIds, input.projectId);
  if (action === "submit") return service.submit(origin, input);
  if (action === "stop")
    return service.stop(origin, input.projectId, input.workId);
  const { latest, enabled, supported } = service.view(origin, input.projectId);
  return {
    enabled,
    supported,
    ...(ctx.conversation === WORLD
      ? {
          latest: latest && {
            workId: latest.workId,
            state: latest.state,
            exitUnverified: latest.exitUnverified,
          },
        }
      : {
          latest: latest && {
            workId: latest.workId,
            state: latest.state,
            summary: latest.summary,
            artifacts: latest.artifacts,
            artifactFailures: latest.artifactFailures,
            resetSession: latest.resetSession,
            deliveryState: latest.deliveryState,
            exitUnverified: latest.exitUnverified,
            errorCode: latest.errorCode,
          },
        }),
  };
}
