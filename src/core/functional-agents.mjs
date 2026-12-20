// @ts-check
import { DREAM_STORY, DREAM_TOOLS } from "../tools/names.mjs";
import { allowed, allowedGroups } from "./policy.mjs";
import { isDesktopConversation } from "../home/desktop-decision.mjs";

export const MEMORY_AGENT_TOOLS = Object.freeze(
  /** @type {const} */ ([
    "memory_search",
    "memory_read",
    "memory_related",
    "dream_search",
    "dream_read",
  ]),
);
export const MEMORY_AGENT_LIMITS = Object.freeze({
  timeoutMs: 10000,
  maxLookups: 3,
});

/** @typedef {ReturnType<typeof import("./config.mjs").validateConfig>["agents"][number]} Role */
/** @typedef {NonNullable<Role["functionalAgents"]>} Definitions */

/** @typedef {ReturnType<typeof import("./config.mjs").validateConfig>} Configuration */
/** @type {WeakMap<Configuration, Configuration>} */
const functionalConfigVersions = new WeakMap();

/** @param {Configuration} config */
export function functionalConfigVersion(config) {
  return functionalConfigVersions.get(config) ?? config;
}

/** @param {Configuration} before @param {Configuration} saved */
export function retainFunctionalConfigVersion(before, saved) {
  // Surviving scopes have the same policy after a group-only edit.
  // Each lookup still checks the current admission of its parent conversation.
  functionalConfigVersions.set(saved, functionalConfigVersion(before));
}

/** @type {Readonly<NonNullable<Definitions["subject"]>>} */
const subjectDefinition = Object.freeze({
  kind: /** @type {const} */ ("subject"),
});
/** @type {Readonly<NonNullable<Definitions["qq"]>>} */
const qqDefinition = Object.freeze({
  kind: /** @type {const} */ ("qq-dialogue"),
});
/** @type {Readonly<{kind: "desktop-dialogue", tools?: never, effort?: never}>} */
const desktopDefinition = Object.freeze({ kind: "desktop-dialogue" });

export const PROJECT_WORK_PREFIX = "@project-work:";

/** @param {string | undefined} conversation */
export function isProjectWork(conversation) {
  return conversation?.startsWith(PROJECT_WORK_PREFIX) === true;
}

/** @param {Role} role @param {Configuration} config */
export function projectWorkBackend(role, config) {
  const work = role.functionalAgents?.work;
  const backend = config.backends.find(
    ({ id }) => id === (work?.backendId ?? role.backendId),
  );
  // A role override can name a model or reasoning mode of a different CLI.
  if (
    backend &&
    backend.id !== role.backendId &&
    ["opencode2", "claude"].includes(backend.type)
  )
    return { ...backend, model: work?.model || backend.model };
  return (
    backend &&
    roleBackendConfig({ ...role, model: work?.model ?? role.model }, backend)
  );
}

/**
 * Resolve a functional identity while leaving the caller's data scope intact.
 * @param {Role} role
 * @param {string} conversation
 * @param {"subject" | "qq" | "memory" | "desktop" | "work" | "dream-cognitive" | "dream-imaginative"} [key]
 * @param {Configuration} [config]
 */
export function resolveFunctionalAgent(role, conversation, key, config) {
  if (isProjectWork(conversation)) {
    if (key && key !== "work") return undefined;
    return {
      key: /** @type {const} */ ("work"),
      kind: /** @type {const} */ ("work"),
      instanceKey: `${role.id}/work/${conversation}`,
      definition: role.functionalAgents?.work ?? {
        kind: /** @type {const} */ ("work"),
        publicOnly: /** @type {const} */ (true),
        tools: undefined,
        effort: undefined,
        instructions: undefined,
        delegatesTo: undefined,
      },
    };
  }
  if (key === "dream-cognitive" || key === "dream-imaginative") {
    if (conversation !== "@dream" || !config) return undefined;
    return dreamAgentProfile(role, config, key);
  }
  if (isDesktopConversation(conversation)) {
    if (key && key !== "desktop") return undefined;
    return {
      key: "desktop",
      kind: /** @type {const} */ ("desktop-dialogue"),
      instanceKey: `${role.id}/desktop/${conversation}`,
      definition: desktopDefinition,
    };
  }
  const ordinaryKey =
    conversation === "@subject"
      ? "subject"
      : /^(group|private):\d+$/.test(conversation)
        ? "qq"
        : undefined;
  if (!ordinaryKey) return undefined;
  key ??= ordinaryKey;
  if (key === "memory") {
    const definition = memoryAgentDefinition(role, config);
    if (definition?.enabled !== true) return undefined;
    // Reuse the role's memory identity without turning it into a data scope.
    return {
      key,
      kind: definition.kind,
      instanceKey: `${role.id}/memory/@memory`,
      definition,
    };
  }
  if (key !== ordinaryKey) return undefined;
  const definition =
    role.functionalAgents?.[key] ??
    (key === "subject" ? subjectDefinition : qqDefinition);
  return {
    key,
    kind: definition.kind,
    instanceKey: `${role.id}/${key}/${conversation}`,
    definition,
  };
}

/**
 * Apply the role overrides consistently to native adapters and Session checks.
 * Empty role settings inherit the ordinary backend defaults.
 * @template {{model: string, effort: string}} Backend
 * @param {Pick<Role, "model" | "effort">} role
 * @param {Backend} backend
 */
export function roleBackendConfig(role, backend) {
  return {
    ...backend,
    model: role.model || backend.model,
    effort: role.effort || backend.effort,
  };
}

/**
 * A memory invocation uses its own settings, independent of the caller's model.
 * @param {{provider?: string, model?: string, effort?: string}} definition
 * @param {{provider: string, model: string, effort: string}} backend
 */
export function memoryModelSelection(definition, backend) {
  return Object.freeze({
    provider: definition.provider ?? backend.provider,
    model: definition.model ?? backend.model,
    effort: definition.effort ?? backend.effort,
  });
}

/** @param {Role} role @param {Configuration} [config] */
function memoryRecallMode(role, config) {
  if (role.memoryRecall === "enabled") return "all";
  if (role.memoryRecall === "disabled") return "off";
  const stored = role.functionalAgents?.memory;
  // An older explicit profile without a trial never delegated from chat.
  if (!role.memoryRecall && stored) return stored.pilot ? "pilot" : "off";
  return config?.backends.find(({ id }) => id === role.backendId)?.type ===
    "dsh"
    ? "all"
    : "off";
}

/**
 * @param {Role} role
 * @param {Configuration} [config]
 * @returns {Definitions["memory"]}
 */
export function memoryAgentDefinition(role, config) {
  if (role.functionalAgents?.memory) return role.functionalAgents.memory;
  if (memoryRecallMode(role, config) !== "all") return undefined;
  const dedicated = config?.backends.filter(
    (backend) => backend.functionalAgentOnly && backend.type !== "opencode2",
  );
  if (dedicated?.length !== 1) return undefined;
  const [backend] = dedicated;
  if (!backend.provider || !backend.model) return undefined;
  // Existing isolated Hosts can be selected implicitly only when unambiguous.
  return {
    kind: /** @type {const} */ ("memory"),
    enabled: true,
    backendId: backend.id,
    tools: [...MEMORY_AGENT_TOOLS],
    onDemand: MEMORY_AGENT_LIMITS,
  };
}

/** @param {Role} role @param {Configuration} config */
export function recallBackendForRole(role, config) {
  const memory = memoryAgentDefinition(role, config);
  if (!memory?.enabled) return undefined;
  const groups = allowedGroups(role, config);
  const scopes = [
    ...groups.map((id) => "group:" + id),
    ...role.allow.users.map((id) => "private:" + id),
  ];
  return scopes.some((scope) => memoryRecallPolicy(role, scope, config))
    ? memory.backendId
    : undefined;
}

/** @param {Role} role @param {string} conversation @param {Configuration} config */
export function memoryRecallPolicy(role, conversation, config) {
  const mode = memoryRecallMode(role, config);
  if (mode === "off" || !allowed(role, conversation, config)) return undefined;
  const caller = resolveFunctionalAgent(role, conversation);
  if (
    caller?.kind !== "qq-dialogue" ||
    !(caller.definition.delegatesTo?.includes("memory") ?? mode === "all") ||
    !role.tools.includes("memory_search") ||
    (caller.definition.tools &&
      !caller.definition.tools.includes("memory_search"))
  )
    return undefined;
  const memory = resolveFunctionalAgent(role, conversation, "memory", config);
  if (
    memory?.kind !== "memory" ||
    !memory.definition.tools.includes("memory_search")
  )
    return undefined;
  const pilot = memory.definition.pilot;
  const opening = conversation.startsWith("group:");
  if (
    mode === "pilot" &&
    !(opening && pilot?.groups.includes(conversation.slice(6)))
  )
    return undefined;
  return {
    mode,
    opening,
    semantic: pilot?.semantic,
    openingTimeoutMs: pilot?.openingTimeoutMs ?? 4000,
    onDemand: memory.definition.onDemand,
  };
}

/** @param {Role} role @param {Configuration} config @param {"dream-cognitive"|"dream-imaginative"} [kind] */
export function dreamAgentProfile(role, config, kind = "dream-cognitive") {
  const { dream } = role;
  const mode =
    kind === "dream-imaginative" ? dream?.imaginative : dream?.cognitive;
  if (!dream?.enabled || !mode?.enabled) return undefined;
  const dedicated = config.backends.filter(
    (backend) => backend.functionalAgentOnly && backend.type !== "opencode2",
  );
  const implicit =
    dedicated.length === 1 && dedicated[0].provider && dedicated[0].model
      ? dedicated[0].id
      : null;
  const backend = config.backends.find(
    ({ id }) => id === (dream.backendId ?? implicit ?? role.backendId),
  );
  if (!backend) return undefined;
  return {
    key: kind,
    kind,
    instanceKey: `${role.id}/${kind}/@dream`,
    definition: {
      kind,
      tools: kind === "dream-imaginative" ? [DREAM_STORY] : DREAM_TOOLS,
      backendId: backend.id,
      model: mode.model || dream.model || backend.model,
      effort: mode.effort || dream.effort || backend.effort,
      provider: backend.provider,
      timeoutMs: mode.timeoutMs,
    },
    backend,
  };
}
