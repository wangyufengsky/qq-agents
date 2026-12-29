// @ts-check
import path from "node:path";
import { z } from "zod";
import { WORLD } from "../core/world-scope.mjs";
import { DESKTOP_CONVERSATION } from "../home/desktop-decision.mjs";

export const WORKSPACE_SCOPES = Object.freeze([
  "subject",
  "desktop",
  "world",
  "qq",
]);

export const WORKSPACE_GIT_TOOLS = Object.freeze([
  "workspace_git_read",
  "workspace_git_contribute",
]);

export const WORKSPACE_TOOLS = Object.freeze([
  "workspace_project",
  "workspace_list",
  "workspace_read",
  "workspace_write",
  "workspace_delete",
  "workspace_history",
  ...WORKSPACE_GIT_TOOLS,
]);

const workspaceId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);

export const workspaceGitSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    allowCommit: z.boolean().default(true),
    allowPushAndPr: z.boolean().default(false),
    allowPeerReview: z.boolean().optional(),
    branchPrefix: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{0,30}\/$/, "Branch prefix must end with /")
      .default("collab/"),
    baseBranch: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._/-]{1,100}$/)
      .optional(),
    remote: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]{1,64}$/)
      .default("origin"),
    auth: z.enum(["token", "gh"]).default("token"),
    useRoleApps: z.boolean().optional(),
    roleWorktrees: z.boolean().optional(),
    autoSyncBase: z.boolean().optional(),
    tokenEnv: z
      .string()
      .regex(/^QQ_GITHUB_[A-Z0-9_]{1,90}$/)
      .default("QQ_GITHUB_WORKSPACE_TOKEN"),
  })
  .prefault({});

const absoluteRoot = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine((p) => path.isAbsolute(p), "Absolute directory path required");
export const workspaceCreationSchema = z
  .strictObject({
    owner: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/),
    root: absoluteRoot,
    roles: z
      .array(workspaceId)
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .nullable()
  .default(null);

export const sharedWorkspaceSchema = z.strictObject({
  id: workspaceId,
  maintainerId: workspaceId.optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).default(""),
  root: absoluteRoot,
  enabled: z.boolean().default(true),
  roles: z.array(workspaceId).max(100).default([]),
  scopes: z
    .array(z.enum(WORKSPACE_SCOPES))
    .min(1)
    .max(4)
    .default(() => [...WORKSPACE_SCOPES])
    .refine((v) => new Set(v).size === v.length, "Duplicate workspace scope"),
  allowDelete: z.boolean().default(false),
  allowImportAsset: z.boolean().default(true),
  maxFileBytes: z
    .number()
    .int()
    .min(1024)
    .max(20 * 1024 * 1024)
    .default(2 * 1024 * 1024),
  git: workspaceGitSchema,
});

export const sharedWorkspacesSchema = z
  .array(sharedWorkspaceSchema)
  .max(32)
  .default([]);

/**
 * @typedef {z.infer<typeof sharedWorkspaceSchema>} SharedWorkspaceConfig
 * @typedef {z.infer<typeof workspaceGitSchema>} WorkspaceGitConfig
 * @typedef {typeof WORKSPACE_SCOPES[number]} WorkspaceScope
 */

/** @param {string} conversation @returns {WorkspaceScope | null} */
export function workspaceScopeForConversation(conversation) {
  if (conversation === "@subject") return "subject";
  if (conversation === WORLD) return "world";
  if (conversation === DESKTOP_CONVERSATION) return "desktop";
  if (/^(group|private):\d+$/.test(conversation)) return "qq";
  return null;
}

/**
 * @param {SharedWorkspaceConfig | undefined} workspace
 * @param {string} agentId
 * @param {string} conversation
 */
export function workspaceAllows(workspace, agentId, conversation) {
  if (!workspace || !workspace.enabled) return false;
  const scope = workspaceScopeForConversation(conversation);
  if (!scope || !workspace.scopes.includes(scope)) return false;
  if (workspace.roles.length > 0 && !workspace.roles.includes(agentId))
    return false;
  return true;
}

/**
 * @param {{sharedWorkspaces?: SharedWorkspaceConfig[]} | undefined} config
 * @param {string} agentId
 * @param {string} conversation
 * @returns {SharedWorkspaceConfig[]}
 */
export function accessibleWorkspaces(config, agentId, conversation) {
  const list = config?.sharedWorkspaces;
  if (!Array.isArray(list) || !list.length) return [];
  return list.filter((workspace) =>
    workspaceAllows(workspace, agentId, conversation),
  );
}

/**
 * @param {{sharedWorkspaces?: SharedWorkspaceConfig[]} | undefined} config
 * @param {string} agentId
 * @param {string} conversation
 */
export function workspaceGitReadable(config, agentId, conversation) {
  return accessibleWorkspaces(config, agentId, conversation).some(
    (ws) => ws.git?.enabled === true,
  );
}

/**
 * @param {{sharedWorkspaces?: SharedWorkspaceConfig[]} | undefined} config
 * @param {string} agentId
 * @param {string} conversation
 */
export function workspaceGitContributable(config, agentId, conversation) {
  return accessibleWorkspaces(config, agentId, conversation).some(
    (ws) =>
      ws.git?.enabled === true &&
      (ws.git.allowCommit === true || ws.git.allowPushAndPr === true),
  );
}

/** @param {{mode?:string,workspaceCreation?: z.infer<typeof workspaceCreationSchema>}} config
 * @param {string} agentId @param {string} conversation */
export function canCreateWorkspace(config, agentId, conversation) {
  return (
    config?.mode === "live" &&
    ["subject", "desktop", "world"].includes(
      workspaceScopeForConversation(conversation) ?? "",
    ) &&
    config.workspaceCreation?.roles.includes(agentId) === true
  );
}
