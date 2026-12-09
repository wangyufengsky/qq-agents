import { z } from "zod";
import { projectWorkTask } from "../core/project-work.mjs";

const sourceEventId = z.string().min(1).max(200);
export const projectWorkDefinitions = {
  project_work: [
    "仅主人私聊。按当前主人来信提交个人项目工作，sourceEventId 必须是本轮真实主人来信。submit 提供 projectId、instruction、requestId，instruction 复制主人来信中的工作要求，可提供 inputs(fileId 数组) 或 parentRunId 续作。结果会送回发起会话。status 和 stop 用同一 projectId，只可查看或停止本会话的工作。按主人意图用 qq_send_file 发送结果里的有效 fileId，未知投递不可自动重发。若有 artifactFailures，按条目说明未登记的原因。",
    z.discriminatedUnion("action", [
      projectWorkTask.extend({ action: z.literal("submit"), sourceEventId }),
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
  { action, sourceEventId, ...input },
) {
  const service = runtime.projectWork;
  const origin = service.qqOrigin(ctx, sourceEventId);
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
    },
  };
}
