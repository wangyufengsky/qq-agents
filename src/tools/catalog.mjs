import { chatReadingAvailable } from "./chat-reading.mjs";
import { WORLD } from "../core/world-scope.mjs";
import { gaiaIntentionAvailable } from "./gaia-intention.mjs";
import { gaiaToolAvailable } from "./gaia-definitions.mjs";
import { gardenPublicScope } from "./garden.mjs";
import { gardenDelegationScope } from "../home/garden-delegations.mjs";
import { DESKTOP_CONVERSATION } from "../home/desktop-decision.mjs";
import {
  linkedVideoAvailable,
  videoVision,
} from "../multimodal/video-policy.mjs";
import { supportsMessageImages } from "../backends/capabilities.mjs";
import { desktopToolAvailable } from "./desktop-policy.mjs";
import { DESKTOP_VISIT_TOOL } from "../home/desktop-visits.mjs";
import { DESKTOP_INVITATION_TOOL } from "../home/desktop-invitations.mjs";
import {
  HOME_INTENT_TOOLS,
  HOME_READ_TOOLS,
  HOME_TOOLS,
} from "../home/policy.mjs";
import { subjectInboxEnabled } from "../core/role-rest.mjs";
import { z } from "zod";
import {
  DESKTOP_ACTIVITY_DECISION,
  DESKTOP_DECISION,
  DESKTOP_HISTORY,
  DESKTOP_ROLE_MAIL,
  DESKTOP_MEMORY_TOOLS,
  DESKTOP_SCREEN_VIEW,
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_BROWSER_CONTROL,
  DESKTOP_BODY_CONTROL,
  FUNCTIONAL_AGENT_RESULT,
  CREATIVE_INTENTION,
  DREAM_STORY,
  isDreamKind,
  CHAT_DREAM_TOOLS,
  DREAM_LIST,
  DREAM_SUBMIT,
  TOOL_NAMES,
  GAIA_TOOLS,
  GAIA_WORLD_TOOLS,
  GAIA_INTENTION,
} from "./names.mjs";
import { memoryRecallPolicy } from "../core/functional-agents.mjs";
import { allowed } from "../core/policy.mjs";
import { actionSpec } from "./action-spec.mjs";
import { toolSpecs, visibleTool } from "./specs.mjs";
import { canUseDraftTool } from "../core/draft-input.mjs";
import { profileConversation } from "../core/profile.mjs";
import { CHAT_MIND_TOOLS } from "./mind.mjs";
import { BOARD_TOOLS } from "../core/board.mjs";
import {
  WORKSPACE_TOOLS,
  accessibleWorkspaces,
  canCreateWorkspace,
  workspaceGitContributable,
  workspaceGitReadable,
} from "../workspace/policy.mjs";

export const discoveryInput = z
  .object({
    names: z.array(z.string().min(1).max(100)).min(1).max(8).optional(),
    action: z.string().min(1).max(100).optional(),
    offset: z.number().int().min(0).default(0),
  })
  .strict();
const context = z
  .string()
  .min(20)
  .describe(
    "Copy the exact value after context= from the CURRENT bridge prompt; not a task explanation. Never reuse an old token or disclose it outside this parameter.",
  );
export const MCP_ENTRY_NAMES = ["bridge_tools", "bridge_call"];
const entries = {
  bridge_tools: [
    '发现当前回合实际允许的工具。省略 names 分页看名称和用途；指定至多8个 names 取得参数 schema。查 gaia_act 时可同时传 names=["gaia_act"] 和 action 只看一种动作的参数。返回短名供 bridge_call 使用。',
    discoveryInput.extend({ context }),
  ],
  bridge_call: [
    "调用已经发现的当前回合工具。context 只放在外层，arguments 严格按该工具 schema 填写。成功以真实回执为准。",
    z
      .object({
        context,
        name: z.string().min(1).max(100),
        arguments: z.record(z.string(), z.unknown()).default({}),
      })
      .strict(),
  ],
};
export function mcpEntrySpecs() {
  return Object.entries(entries).map(([name, [description, schema]]) => {
    const inputSchema = z.toJSONSchema(schema, {
      target: "draft-7",
      io: "input",
    });
    delete inputSchema.$schema;
    return { name, description, inputSchema };
  });
}
export function parseMcpEntry(name, input) {
  if (!entries[name]) throw Error("UNKNOWN_TOOL");
  return entries[name][1].parse(input);
}
// Native adapters and the DSH relay must describe the same session catalogue.
export const desktopSessionSpecOptions = Object.freeze({
  desktopUnified: true,
  desktopBodyV2: true,
  desktopBodyCrossDisplay: true,
  desktopBodyInteractions: true,
  desktopPublicWave: true,
});

export function scopedCatalog(runtime, ctx, input) {
  const args = discoveryInput.parse(input),
    a = runtime.assertActive(ctx);
  const restricted = ctx.worldRestrictedRead
    ? (runtime.worldResidents.privateTools(ctx) ?? [])
    : undefined;
  const current = restricted
    ? restricted.map(({ name }) => name)
    : runtime.toolsForContext(a, ctx);
  const allowed = (ctx.allowedTools || current).filter(
    (n) => current.includes(n) && visibleTool(n, !!ctx.worldTurn),
  );
  if (args.names?.some((n) => !allowed.includes(n)))
    throw Error("TOOL_DISABLED");
  const names = args.names || allowed.slice(args.offset, args.offset + 20);
  return {
    network: {
      autonomous:
        !ctx.desktopRoleMailPrivate &&
        ctx.runtimeKind !== "functional-agent" &&
        !isDreamKind(ctx.runtimeKind) &&
        (ctx.runtimeKind !== "desktop" || ctx.desktopUnified) &&
        a.network?.autonomous === true,
    },
    tools: (restricted
      ? names.map((name) => restricted.find((spec) => spec.name === name))
      : toolSpecs(names, {
          worldTurn: !!ctx.worldTurn,
          worldMail:
            (ctx.conversation === WORLD || ctx.conversation === "@subject") &&
            runtime.desktopRoleMailbox.unified(a.id),
          privateMail: Boolean(ctx.desktopRoleMailPrivate),
          ...(ctx.runtimeKind === "dream-cognitive"
            ? { dream: true }
            : ctx.desktopUnified || ctx.worldTurn
              ? desktopSessionSpecOptions
              : {
                  desktopBodyV2:
                    runtime.desktopVisits.client?.bodyProtocol === 2,
                  desktopBodyCrossDisplay:
                    runtime.desktopVisits.client?.bodyCrossDisplay === true,
                  desktopBodyInteractions:
                    runtime.desktopVisits.interactionsAvailable(),
                  desktopPublicWave:
                    runtime.desktopVisits.publicBodyAvailable(),
                  desktopWindowApproach: Boolean(
                    runtime.desktopVisits.body.windowApproachGrant(ctx),
                  ),
                }),
        })
    ).map((s) =>
      args.names
        ? args.action && s.name === "gaia_act"
          ? actionSpec(s, args.action)
          : s
        : { name: s.name, description: s.description },
    ),
    total: allowed.length,
    nextOffset:
      !args.names && args.offset + 20 < allowed.length
        ? args.offset + 20
        : null,
  };
}

const desktopLocalTools = new Set([
  DESKTOP_DECISION,
  DESKTOP_ACTIVITY_DECISION,
  DESKTOP_HISTORY,
  DESKTOP_ROLE_MAIL,
  DESKTOP_BODY_CONTROL,
  DESKTOP_SCREEN_VIEW,
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_BROWSER_CONTROL,
]);
const desktopImplicitTools = new Set([
  ...CHAT_DREAM_TOOLS,
  ...CHAT_MIND_TOOLS,
  ...BOARD_TOOLS,
  ...WORKSPACE_TOOLS,
  ...HOME_TOOLS,
  "garden_read",
  "garden_act",
]);
const otherScopeTools = new Set([
  "memory_recall",
  "generated_image_list",
  "protected_work_submit",
  "intent_decide",
  "subject_log",
  "subject_next_wake",
  "subject_inbox_decide",
  "subject_rest",
  ...GAIA_WORLD_TOOLS,
  "self_review",
  "story_circle",
  "world_dialogue_read",
  "story_read",
  "room_intent_resolve",
  "room_scene_patch",
  "room_scene_undo",
  "room_publish",
  "room_publish_snapshot",
  "room_retract",
  DESKTOP_VISIT_TOOL,
  DESKTOP_INVITATION_TOOL,
]);
export const DESKTOP_SESSION_TOOLS = Object.freeze(
  [
    ...new Set([
      ...desktopLocalTools,
      ...TOOL_NAMES.filter(
        (name) =>
          !otherScopeTools.has(name) &&
          (!name.startsWith("qq_") || name === "qq_image_read") &&
          !/^(ops_|qzone_|game_|social_|app_share_)/.test(name),
      ),
    ]),
  ].sort(),
);

export const WORLD_DESKTOP_TOOLS = Object.freeze([
  DESKTOP_SCREEN_VIEW,
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_BROWSER_CONTROL,
  DESKTOP_BODY_CONTROL,
]);
export const WORLD_SESSION_TOOLS = Object.freeze(
  [
    ...new Set([
      ...DESKTOP_SESSION_TOOLS,
      ...GAIA_TOOLS,
      ...GAIA_WORLD_TOOLS,
      GAIA_INTENTION,
      "subject_inbox_decide",
    ]),
  ].filter(
    (name) =>
      ![
        DESKTOP_DECISION,
        DESKTOP_ACTIVITY_DECISION,
        DESKTOP_HISTORY,
        "qq_image_read",
      ].includes(name),
  ),
);

export function desktopSessionToolAuthorized(agent, name, config) {
  if (GAIA_TOOLS.includes(name))
    return gaiaToolAvailable(agent, name, DESKTOP_CONVERSATION, config, true);
  if (name === DESKTOP_SCREEN_VIEW) {
    const backend = config.backends.find(({ id }) => id === agent.backendId);
    return Boolean(backend && supportsMessageImages(backend));
  }
  if (desktopLocalTools.has(name)) return true;
  if (
    ["subject_inbox_submit", "subject_inbox_list", "subject_mail"].includes(
      name,
    )
  )
    return subjectInboxEnabled(agent);
  if (name.startsWith("board_") && !config.board.enabled) return false;
  const configured =
    agent.tools.includes(name) ||
    (name === "file_read" && agent.tools.includes("file_list")) ||
    (name === "file_revise" && agent.tools.includes("file_create"));
  if (!configured && !desktopImplicitTools.has(name)) return false;
  if (name === "video_read") return videoVision(agent, config);
  if (name === "garden_act") return true;
  if (name.startsWith("file_")) {
    if (!agent.files?.enabled) return false;
    if (name === "file_create" || name === "file_revise")
      return agent.files.create;
    if (name === "file_delete") return agent.files.delete;
    if (name === "file_download")
      return agent.files.download || agent.files.receive;
    return true;
  }
  return toolAvailable(agent, name, DESKTOP_CONVERSATION, config, true);
}

export function toolAvailable(
  agent,
  name,
  conversation,
  config,
  unifiedDesktop = false,
) {
  if (conversation.startsWith("@project-work:")) return false;
  const connection =
    agent.connectionId &&
    config?.connections?.find((c) => c.id === agent.connectionId);
  if (connection?.gateway === "milky") {
    if (
      name === "qq_official_sticker_remark" ||
      (name === "qq_react" && !conversation.startsWith("group:"))
    )
      return false;
    if (
      !connection.satori &&
      [
        "qq_official_sticker_collect",
        "qq_peer_qzone_read",
        "qzone_read",
        "qzone_post",
      ].includes(name)
    )
      return false;
  }
  if (name.startsWith("workspace_")) {
    if (!agent.connectionId && /^(group|private):/.test(conversation))
      return false;
    if (conversation === WORLD && !config?.gaia?.avatarRoles.includes(agent.id))
      return false;
    const workspaces = accessibleWorkspaces(config, agent.id, conversation);
    if (name === "workspace_project")
      return canCreateWorkspace(config, agent.id, conversation);
    if (!workspaces.length)
      return (
        name === "workspace_list" &&
        canCreateWorkspace(config, agent.id, conversation)
      );
    if (name === "workspace_delete")
      return workspaces.some((ws) => ws.allowDelete);
    if (name === "workspace_git_read")
      return workspaceGitReadable(config, agent.id, conversation);
    if (name === "workspace_git_contribute")
      return workspaceGitContributable(config, agent.id, conversation);
    return true;
  }
  // Unbinding keeps past records accessible but cannot authorize new QQ work.
  if (
    !agent.connectionId &&
    (/^(qq_|qzone_|app_share_)/.test(name) || name === "intent_create")
  )
    return false;
  if (name === "project_work")
    return (
      agent.files.enabled &&
      (conversation === "@subject" ||
        (conversation === WORLD &&
          config?.gaia?.avatarRoles.includes(agent.id)) ||
        allowed(agent, conversation, config))
    );
  if (conversation === WORLD) {
    if (
      !config?.gaia?.avatarRoles.includes(agent.id) ||
      !WORLD_SESSION_TOOLS.includes(name)
    )
      return false;
    if (name === GAIA_INTENTION)
      return gaiaIntentionAvailable(agent, conversation, config);
    if (GAIA_TOOLS.includes(name) || GAIA_WORLD_TOOLS.includes(name))
      return gaiaToolAvailable(agent, name, conversation, config);
    if (WORLD_DESKTOP_TOOLS.includes(name)) return true;
    if (name === "subject_inbox_decide") return subjectInboxEnabled(agent);
    if (name === DESKTOP_ROLE_MAIL) return config.desktopHome?.enabled === true;
    return desktopSessionToolAuthorized(agent, name, config);
  }
  if (GAIA_WORLD_TOOLS.includes(name)) return false;
  if (name === GAIA_INTENTION)
    return gaiaIntentionAvailable(agent, conversation, config);
  if (GAIA_TOOLS.includes(name))
    return gaiaToolAvailable(agent, name, conversation, config, unifiedDesktop);
  if (CHAT_DREAM_TOOLS.includes(name))
    return (
      agent.dream?.enabled &&
      (agent.dream.cognitive?.enabled || agent.dream.imaginative?.enabled) &&
      agent.tools.includes("memory_search") &&
      (/^(group|private):\d+$/.test(conversation) ||
        conversation === "@subject" ||
        (conversation === DESKTOP_CONVERSATION &&
          config?.desktopHome?.enabled === true))
    );
  if (name === DESKTOP_ROLE_MAIL)
    return (
      config?.desktopHome?.enabled === true &&
      (conversation === "@subject" || conversation === DESKTOP_CONVERSATION)
    );
  if (name === CREATIVE_INTENTION)
    return (
      conversation === "@subject" &&
      (agent.subject?.enabled === true ||
        agent.behavior?.proactive?.enabled === true)
    );
  if (name === "world_dialogue_read" || name === "story_read")
    return chatReadingAvailable(agent, name, conversation, config);
  if (name === "story_circle")
    return conversation === "@subject" && agent.tools.includes(name);
  if (name === "garden_read") return gardenPublicScope(conversation);
  if (name === "garden_act")
    return conversation === "@subject" || gardenDelegationScope(conversation);
  if (name === DESKTOP_VISIT_TOOL || name === DESKTOP_INVITATION_TOOL)
    return conversation === "@subject";
  if (
    name === DESKTOP_ACTIVITY_DECISION ||
    name === DESKTOP_DECISION ||
    name === DESKTOP_HISTORY ||
    name === DREAM_STORY ||
    name === DREAM_LIST ||
    name === DREAM_SUBMIT ||
    name === FUNCTIONAL_AGENT_RESULT
  )
    return false;
  if (conversation === DESKTOP_CONVERSATION && !unifiedDesktop) {
    if (DESKTOP_MEMORY_TOOLS.includes(name))
      return (
        config?.desktopHome?.enabled === true && agent.tools.includes(name)
      );
    return Boolean(config && desktopToolAvailable(agent, name, config));
  }
  if (
    name === DESKTOP_SCREEN_VIEW ||
    name === DESKTOP_NATIVE_CONTROL ||
    name === DESKTOP_BROWSER_CONTROL ||
    name === DESKTOP_BODY_CONTROL
  )
    return false;
  if (name === "video_read")
    return linkedVideoAvailable(agent, conversation, config);
  if (name === "memory_recall")
    return Boolean(config && memoryRecallPolicy(agent, conversation, config));
  if (name === "subject_next_wake" || name === "subject_rest")
    return (
      conversation === "@subject" &&
      (agent.subject.enabled || agent.behavior.proactive.enabled)
    );
  if (name === "subject_mail")
    return (
      subjectInboxEnabled(agent) &&
      (conversation === "@subject" ||
        /^(group|private):\d+$/.test(conversation))
    );
  if (name.startsWith("subject_inbox_"))
    return (
      subjectInboxEnabled(agent) &&
      (name === "subject_inbox_submit"
        ? /^(group|private):\d+$/.test(conversation) ||
          (conversation === "@subject" &&
            config?.gaia?.avatarRoles.includes(agent.id))
        : name === "subject_inbox_list"
          ? conversation === "@subject" ||
            /^(group|private):\d+$/.test(conversation)
          : conversation === "@subject")
    );
  if (name === "file_delete")
    return (
      agent.files?.enabled === true &&
      agent.files.delete === true &&
      profileConversation(agent, conversation)
    );
  if (name === "qq_draft")
    return (
      /^(private|group):\d+$/.test(conversation) &&
      agent.tools.some((tool) => canUseDraftTool(agent, tool))
    );
  if (HOME_TOOLS.includes(name))
    return (
      agent.home?.enabled === true &&
      (name !== "room_scene_view" || agent.home.sceneView?.enabled === true) &&
      (HOME_INTENT_TOOLS.includes(name)
        ? agent.home.intents?.enabled === true &&
          (name !== "room_intent_resolve" || conversation === "@subject")
        : HOME_READ_TOOLS.includes(name) ||
          (conversation === "@subject" &&
            ((name !== "room_publish" && name !== "room_publish_snapshot") ||
              agent.home.publishing === true) &&
            (name !== "room_publish_snapshot" ||
              agent.home.projectSnapshots?.enabled === true)))
    );
  if (name === "qq_react")
    return (
      agent.behavior.actions?.react === true &&
      /^(private|group):/.test(conversation)
    );
  if (name === "qq_group_info_read" || name === "qq_group_members_read")
    return (
      agent.behavior?.actions?.groupRead === true &&
      /^group:[1-9]\d{0,19}$/.test(conversation)
    );
  if (name === "qq_peer_profile_read")
    return (
      agent.behavior?.actions?.peerProfile === true &&
      /^(private|group):/.test(conversation)
    );
  if (name === "qq_profile_read" || name === "qq_profile_update")
    return (
      agent.behavior?.actions?.profile === true &&
      profileConversation(agent, conversation)
    );
  if (name === "qq_peer_qzone_read")
    return (
      agent.behavior?.actions?.peerQzone === true &&
      /^(private|group):[1-9]\d{4,19}$/.test(conversation)
    );
  if (name === "qzone_read" || name === "qzone_post")
    return (
      agent.behavior?.actions?.qzone === true &&
      profileConversation(agent, conversation)
    );
  if (name === "qq_recall")
    return (
      agent.behavior?.actions?.recall === true &&
      /^(private|group):/.test(conversation)
    );
  if (name.startsWith("game_"))
    return (
      agent.games?.enabled === true &&
      !["game_act", "game_view"].includes(name) &&
      /^(private|group):/.test(conversation)
    );
  if (name.startsWith("github_")) return agent.github?.enabled === true;
  // These legacy readers bypass App permissions, budgets and source records.
  if (name.startsWith("social_")) return false;
  if (name.startsWith("qq_schedule_"))
    return (
      agent.scheduler.enabled &&
      agent.ownerIds.some((id) => conversation === `private:${id}`)
    );
  // Protected work never reaches the shared board, whatever the scope list says.
  if (name.startsWith("board_")) return !conversation.startsWith("@work:");
  if (name === "protected_work_submit")
    return conversation.startsWith("@work:");
  if (name.startsWith("ops_"))
    return agent.operations.enabled && conversation.startsWith("@work:");
  if (name.startsWith("app_") || name === "qq_read_share_card")
    return (
      name === "app_capabilities" ||
      (agent.apps.enabled &&
        (!name.startsWith("app_share_") || agent.apps.sharing))
    );
  return true;
}
