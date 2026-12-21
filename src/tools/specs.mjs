// @ts-check
import { dreamReadDefinitions } from "./dream.mjs";
import { astralPostHelp } from "./gaia-definitions.mjs";
import { worldIntentionDefinition } from "./gaia-intention.mjs";
import { z } from "zod";
import { functionalResultSchemaConditions } from "./functional-result.mjs";
import { definitions, desktopRoleMailSourceId } from "./definitions.mjs";
import {
  DESKTOP_ACTIVITY_DECISION,
  DESKTOP_BODY_CONTROL,
  DESKTOP_DECISION,
  DESKTOP_ROLE_MAIL,
  DESKTOP_BROWSER_CONTROL,
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_SCREEN_VIEW,
  FUNCTIONAL_AGENT_RESULT,
  GAIA_INTENTION,
  TOOL_NAMES,
} from "./names.mjs";
import {
  unifiedActivitySchema,
  unifiedChatSchema,
} from "../home/desktop-decision.mjs";
import { legacyNativeActionSchema } from "../home/desktop-native.mjs";
import { legacyBrowserActionSchema } from "../home/desktop-browser.mjs";
import {
  bodyActionSchema,
  desktopPublicWaveSchema,
  desktopSessionBodyActionSchema,
  legacyBodyActionSchema,
  windowApproachAction,
  standardInteractiveBodyActionSchema,
} from "../home/desktop-body-protocol.mjs";
export { TOOL_NAMES } from "./names.mjs";

const legacyBodyDescription =
  "根据管理员新的桌边指令控制你自己的桌宠浮窗。move 的 door 是去小门旁，seat 是坐回座位，仅限同屏。state 读取位置，pose 调整朝向，stop 停止，status 用原 requestId 查询本轮结果。每个新操作使用不同 requestId，等待 completed 后才确认完成。手动接管后等管理员的新指令，取消或未确认时不换 ID 重试。";
// World garden authority belongs to the local service. Keep the underlying
// grant for its nested check without advertising a direct management call.
/** @param {string} name @param {boolean} worldTurn */
export function visibleTool(name, worldTurn) {
  return !worldTurn || (name !== "garden_act" && name !== "garden_read");
}

export function toolSpecs(
  enabled = TOOL_NAMES,
  {
    context = false,
    dream = false,
    desktopUnified = false,
    worldMail = false,
    worldTurn = false,
    privateMail = false,
    desktopBodyV2 = true,
    desktopBodyCrossDisplay = false,
    desktopBodyInteractions = false,
    desktopPublicWave = false,
    desktopWindowApproach = false,
  } = {},
) {
  return enabled
    .filter((n) => Object.hasOwn(definitions, n) && visibleTool(n, worldTurn))
    .map((name) => {
      const special =
        dream &&
        dreamReadDefinitions[
          /** @type {keyof typeof dreamReadDefinitions} */ (name)
        ];
      const [description, schema] =
        worldTurn && name === GAIA_INTENTION
          ? worldIntentionDefinition
          : special ||
            definitions[/** @type {keyof typeof definitions} */ (name)];
      const nativeControl = name === DESKTOP_NATIVE_CONTROL;
      const browserControl = name === DESKTOP_BROWSER_CONTROL;
      const scopedSchema = desktopUnified
        ? name === DESKTOP_BODY_CONTROL
          ? desktopSessionBodyActionSchema
          : name === DESKTOP_DECISION
            ? unifiedChatSchema
            : name === DESKTOP_ACTIVITY_DECISION
              ? unifiedActivitySchema
              : schema
        : nativeControl
          ? legacyNativeActionSchema
          : browserControl
            ? legacyBrowserActionSchema
            : schema;
      const controlDescription = nativeControl
        ? "在获准的本机窗口操作。request 可向主人请求控制窗口（target=window）或现有浏览器（target=browser），等待主人在小窝工具中选择目标并授权。grants 返回当前授权和本次到访中每类目标最近一次申请的状态 pending、granted 或 denied。requestId 标识申请，grantId 标识授权。有多个目标时填写 grantId。先 observe 获取当轮元素引用，再 click、set-value 或 scroll。revoke 撤销你自己的指定授权。发出后结果未确认时勿自动重试。"
        : "在后台独立标签页中操作。操作主人已打开的浏览器窗口使用 desktop_native_control。grants 列出你自己的授权。有多个目标时填写 grantId。使用 navigate 或 observe 获取当轮元素引用，再 click 或 fill。联网遵循角色独立联网策略：已登记的精确公开网址（network.publicUrls）或当轮已认证主人/管理员消息明确包含该精确公开网址时（navigate 传该消息的 requestEventId）仅授权只读 navigate/observe，重定向仍逐跳检查，fill 或触发 POST 的 click 等写入需开启自主联网或当轮精确批准；普通聊天与个人日记不阻断联网，受保护来源仍受限。fill 成功返回操作后的页面观察；ACTION_UNCONFIRMED 表示结果未知，先重新 observe 核对。close 关闭浏览器目标，revoke 撤销你自己的指定授权。";
      const body = name === DESKTOP_BODY_CONTROL;
      const legacyBody = body && !desktopBodyV2;
      const bodyDescription =
        name === "gaia_act" && worldTurn
          ? description + astralPostHelp
          : body && desktopBodyCrossDisplay && typeof description === "string"
            ? description.replace(
                "移动仅限同屏",
                "可沿相邻工作区跨屏移动，间隙或过窄边界不可达",
              )
            : description;
      const actionSchema =
        body && desktopWindowApproach
          ? z.union([
              desktopBodyInteractions
                ? standardInteractiveBodyActionSchema
                : desktopPublicWave
                  ? desktopPublicWaveSchema
                  : bodyActionSchema,
              windowApproachAction,
            ])
          : undefined;
      if (name === DESKTOP_ROLE_MAIL && (worldMail || privateMail)) {
        const requestId = z.string().min(1).max(120);
        const schema = privateMail
          ? z.discriminatedUnion("action", [
              z.strictObject({
                action: z.literal("send"),
                requestId,
                text: z.string().trim().min(1).max(1000),
              }),
              z.strictObject({ action: z.literal("status"), requestId }),
            ])
          : z.discriminatedUnion("action", [
              z.strictObject({
                action: z.literal("prepare"),
                requestId,
                sourceId: desktopRoleMailSourceId.optional(),
              }),
              z.strictObject({ action: z.literal("status"), requestId }),
            ]);
        const inputSchema = z.toJSONSchema(schema, {
          target: "draft-7",
          io: "input",
        });
        delete inputSchema.$schema;
        inputSchema.type = "object";
        return {
          name,
          description: privateMail
            ? "私下用 send 填 requestId 与正文 text。引用来源时可读本封选定的完整现场原话、便笺、递话或日志的摘要和下一步。读过普通聊天或桌面观察不阻断嘱托，受保护来源（运维、私有仓库、私密社交、受保护工作）仍受限。填写已准备的嘱托须使用原 requestId。status 可检查送达状态。"
            : "用 prepare 和新 requestId 安排一次私人嘱托回合。不填正文；sourceId 可指定本轮已呈现且可转述的现场发言、主人格日志、同场景备忘或同代递话。开场和本轮工具回执中已收到的材料都可选。读过普通聊天或桌面观察不阻断嘱托，受保护来源仍受限。choices 提供可选编号。sourceId=none 表示不依赖原话。届时用同一 requestId 私下填写正文。status 用原 requestId 检查准备和送达情况。",
          inputSchema,
        };
      }
      const inputSchema = z.toJSONSchema(
        /** @type {import("zod").ZodType} */ (
          desktopUnified
            ? scopedSchema
            : legacyBody
              ? legacyBodyActionSchema
              : actionSchema
                ? actionSchema
                : body && !desktopBodyInteractions
                  ? desktopPublicWave
                    ? desktopPublicWaveSchema
                    : bodyActionSchema
                  : body
                    ? standardInteractiveBodyActionSchema
                    : scopedSchema
        ),
        { target: "draft-7", io: "input" },
      );
      inputSchema.type = "object";
      if (name === "gaia_act" && inputSchema.oneOf) {
        // Keep action discovery flat when one action selects its shape by operation.
        inputSchema.oneOf = inputSchema.oneOf
          .flatMap((option) => option.oneOf ?? [option])
          .filter((option) => {
            const action = option.properties?.action;
            return (
              worldTurn ||
              typeof action !== "object" ||
              action.const !== "astral.post"
            );
          });
      }
      if (name === FUNCTIONAL_AGENT_RESULT)
        Object.assign(
          inputSchema,
          structuredClone(functionalResultSchemaConditions),
        );
      if (context) {
        /** @param {any} s */
        const add = (s) => {
          if (s.properties) {
            s.properties.context = {
              type: "string",
              minLength: 20,
              description:
                "Opaque authorization token: copy the exact value after context= from the CURRENT bridge prompt. This is not a task explanation or conversation summary. Never invent it, reuse a previous turn's token, or disclose it outside this tool parameter.",
            };
            s.required = [...(s.required || []), "context"];
          }
          for (const key of ["anyOf", "oneOf"]) if (s[key]) s[key].forEach(add);
        };
        add(inputSchema);
      }
      delete inputSchema.$schema;
      const approachDescription =
        desktopWindowApproach && body
          ? " 可用 approach-window 靠近当前获准关注的窗口；手动移动会立即接管。"
          : "";
      return {
        name,
        description:
          desktopUnified && name === DESKTOP_SCREEN_VIEW
            ? "主人开启全桌面观察后，在场期间可按需查看全部显示器。调用参数为空，画面用于当前桌面回合。未获授权时返回 DESKTOP_SCREEN_DENIED。"
            : desktopUnified && name === DESKTOP_DECISION
              ? "向在场同伴和主人说话。say 提供 text 或通过 garden_read 获得的花园 mediaId，发布成功返回 published，awaiting-refresh 表示本轮发言额度用尽。安静旁听用 silent，离开桌面用 leave。"
              : desktopUnified && name === DESKTOP_ACTIVITY_DECISION
                ? "用 wait 或 rest 设置下次自主唤醒的间隔（waitMinutes，正整数分钟），silent 表示本轮保持安静，leave 离开桌面。"
                : desktopUnified && body
                  ? bodyDescription +
                    " gesture 播放 jump、climb、land 或 wave。向一位在场同伴挥手时提供 recipient。小动作用 small-action：operation=list 查询当前外观支持的中文动作名和分类，operation=play 携带 name 按名播放。"
                  : desktopUnified && (nativeControl || browserControl)
                    ? controlDescription
                    : (legacyBody
                        ? legacyBodyDescription
                        : body && desktopBodyInteractions
                          ? bodyDescription +
                            " gesture 播放 jump、climb、land 或 wave。interaction 仅用于本轮双方已同意的互动步骤，填入提示中的 interactionId。" +
                            (desktopPublicWave
                              ? " 点名挥手用 recipient，回应已有招呼可附 replyTo。"
                              : "")
                          : body && desktopPublicWave
                            ? bodyDescription +
                              " 可向在场角色挥手。用 gesture 的 wave 搭配 recipient，回礼可附 publicSpace.recent 中的 replyTo。双方同意的协作步骤使用 interaction 和提示里的 interactionId。"
                            : bodyDescription) + approachDescription,
        inputSchema,
      };
    });
}
