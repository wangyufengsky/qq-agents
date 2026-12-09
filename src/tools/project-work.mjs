import { z } from "zod";
import { projectWorkTask } from "../core/project-work.mjs";

const sourceEventId = z.string().min(1).max(200);
export const projectWorkDefinitions = {
  project_work: [
    "仅主人私聊。按当前主人来信提交个人项目工作，sourceEventId 必须是本轮可信主人来信。submit 提供 projectId、instruction、requestId，instruction 可整理本轮主人明确提出的工作要求；合并多条来信时把其余来信填入 sourceEventIds。读过受保护运维、私有仓库等受限来源的上下文无法派发工作。引用旧资料时先在本轮查阅原文，已撤回资料不能继续使用。可提供 inputs(fileId 数组) 或 parentRunId 续作。结果会送回发起会话。status 和 stop 只处理本会话的工作。exitUnverified 表示执行器退出尚待确认，这时仍占用工作，stop 可复核退出。按主人意图用 qq_send_file 发送结果里授权的 fileId 和 name。两条路径可能共享同一 fileId，请按各自名称交付。未知投递不可自动重发。若有 artifactFailures，按条目说明未登记的原因。",
    z.discriminatedUnion("action", [
      projectWorkTask.extend({
        action: z.literal("submit"),
        sourceEventId,
        sourceEventIds: z.array(sourceEventId).max(10).optional(),
      }),
      z.strictObject({
        action: z.literal("status"),
        projectId: z.uuid(),
        sourceEventId,
      }),
      z.strictObject({
        action: z.literal("stop"),
        projectId: z.uuid(),
        workId: z.uuid(),
        sourceEventId,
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
  const origin = service.qqOrigin(ctx, sourceEventId, sourceEventIds);
  if (action === "submit") return service.submit(origin, input);
  if (action === "stop")
    return service.stop(origin, input.projectId, input.workId);
  const { latest, enabled, supported } = service.view(origin, input.projectId);
  return {
    enabled,
    supported,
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
  };
}
