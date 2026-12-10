import { z } from "zod";
import { WORLD } from "../core/world-scope.mjs";
import { projectWorkTask } from "../core/project-work.mjs";

export const projectWorkDefinitions = {
  project_work: [
    "派发、查看或停止该角色的个人项目工作。管理台、主人格、现场有管理员发言的世界回合，以及已准入 QQ 会话中名单内用户的当轮真实请求可派活。submit 提供 projectId、instruction、requestId，可选 inputs 或 parentRunId。群聊本轮有多位发言人时，传发起该任务的 sourceEventId。项目各入口共用目录和历史。产物是角色文件库中的普通文件，按用户意图可用 qq_send_file 交付。",
    z.discriminatedUnion("action", [
      projectWorkTask.extend({
        action: z.literal("submit"),
        sourceEventId: z.string().min(1).optional(),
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
  const origin =
    ctx.conversation === "@subject"
      ? service.subjectOrigin(ctx)
      : ctx.conversation === WORLD
        ? service.worldOrigin(ctx)
        : service.qqOrigin(ctx, { submit: action === "submit", sourceEventId });
  if (action === "submit") return service.submit(origin, input);
  if (action === "stop")
    return service.stop(origin, input.projectId, input.workId);
  return service.view(origin, input.projectId);
}
