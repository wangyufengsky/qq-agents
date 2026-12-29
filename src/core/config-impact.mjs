// @ts-check
import { isDeepStrictEqual } from "node:util";
import { backendSessionConfig } from "../backends/session-contract.mjs";
import { allowed } from "./config.mjs";
import { roleBackendConfig } from "./functional-agents.mjs";
/** @typedef {{id: string, [key: string]: unknown}} Entity */
/** @typedef {ReturnType<typeof import("./config.mjs").validateConfig>} Configuration */
/** @typedef {Configuration["agents"][number]} Agent */
/** @template {Entity} T
 * @param {T[]} before @param {T[]} after @param {(value: T) => unknown} project */
function changed(before, after, project) {
  const old = new Map(before.map((v) => [v.id, v]));
  const next = new Map(after.map((v) => [v.id, v]));
  return new Set(
    [...old.keys(), ...next.keys()].filter((id) => {
      const a = old.get(id),
        b = next.get(id);
      return !isDeepStrictEqual(
        a ? project(a) : undefined,
        b ? project(b) : undefined,
      );
    }),
  );
}
/** Recovery policy is read on each tick; editing it must not drop the socket.
 * @param {Entity} value */
function connectionOperational(value) {
  const {
    label: _label,
    recovery: _recovery,
    webUrl: _webUrl,
    // The optional HTTP client has no role in QQ identity or socket recovery.
    satori: _satori,
    ...rest
  } = value;
  return rest;
}
/** @param {Entity} value */
function connectionIdentity(value) {
  const {
    httpUrl: _h,
    wsUrl: _w,
    tokenEnv: _t,
    ...rest
  } = connectionOperational(value);
  return rest;
}
/** @param {Configuration} config @param {string} agentId */
function agentBackend(config, agentId) {
  const a = config.agents.find((a) => a.id === agentId);
  if (!a) return undefined;
  const b = config.backends.find((b) => b.id === a.backendId);
  if (!b) return undefined;
  return backendSessionConfig(roleBackendConfig(a, b));
}
/** @param {NonNullable<Agent["functionalAgents"]>["subject" | "qq"]} value */
function conversationAgentPolicy(value) {
  if (!value) return undefined;
  const { kind: _kind, effort: _effort, ...policy } = value;
  return Object.keys(policy).length ? policy : undefined;
}
/** @param {Agent} value */
function agentPolicy(value) {
  // Scheduling, display and limits do not revoke a transcript's authority.
  // Permission-bearing policies stay in the comparison and still cancel work.
  const {
    paused: _p,
    wake: _w,
    behavior: _b,
    contextPolicy: _c,
    selfPolicy: _s,
    dream: _dream,
    persona: _persona,
    effort: _effort,
    model: _model,
    workDailyLimit: _workDailyLimit,
    functionalAgents,
    ...rest
  } = value;
  const {
    intervalMs: _i,
    staminaTier: _tier,
    staminaRules: _staminaRules,
    maxContactsPerDay: _contacts,
    contactCooldownMs: _cooldown,
    unansweredCooldownMs: _unanswered,
    maxToolCallsPerTurn: _tools,
    sessionMode: _mode,
    ...subject
  } = value.subject;
  const {
    timezone: _tz,
    maxTasks: _max,
    perTaskPerDay: _task,
    totalPerDay: _total,
    perGroupPerDay: _group,
    minIntervalMin: _interval,
    missedGraceMin: _grace,
    jitterMin: _jitter,
    quietEnabled: _quiet,
    quietAllDay: _day,
    quietStart: _start,
    quietEnd: _end,
    holidays: _holidays,
    ...scheduler
  } = value.scheduler;
  return {
    ...rest,
    functionalAgents: {
      subject: conversationAgentPolicy(functionalAgents?.subject),
      qq: conversationAgentPolicy(functionalAgents?.qq),
      memory: functionalAgents?.memory,
    },
    imageInputEnabled: value.behavior.imageInput.enabled,
    scheduler,
    tools: unordered(value.tools),
    ownerIds: unordered(value.ownerIds),
    aliases: unordered(value.aliases),
    allow: { users: unordered(value.allow.users) },
    voice: { ...value.voice, tts: { enabled: value.voice.tts.enabled } },
    subject: {
      ...subject,
      groups: unordered(subject.groups),
      users: unordered(subject.users),
      readTools: unordered(subject.readTools),
    },
  };
}
/** @param {string[]} values */
const unordered = (values) => [...new Set(values)].sort();
/** Field names only: neither configuration values nor credentials enter history.
 * @param {Configuration} before @param {Configuration} after @param {string} id */
export function changedConfigFields(before, after, id) {
  const a = before.agents.find((a) => a.id === id),
    b = after.agents.find((a) => a.id === id);
  /** @param {string} kind @param {Record<string,unknown> | undefined} left @param {Record<string,unknown> | undefined} right */
  const fields = (kind, left, right) =>
    [...new Set([...Object.keys(left || {}), ...Object.keys(right || {})])]
      .filter((key) => !isDeepStrictEqual(left?.[key], right?.[key]))
      .map((key) => kind + "." + key);
  return [
    ...fields("agent", a, b),
    ...fields(
      "backend",
      before.backends.find((x) => x.id === a?.backendId),
      after.backends.find((x) => x.id === b?.backendId),
    ),
    ...fields(
      "connection",
      before.connections.find((x) => x.id === a?.connectionId),
      after.connections.find((x) => x.id === b?.connectionId),
    ),
    ...(before.mode !== after.mode ? ["mode"] : []),
  ];
}
/** Tools and app/file permissions are supplied with every turn, and a changed tool
 * set retires the session through the context lifecycle; the adapter can stay.
 * @param {Agent} value */
function backendPolicy(value) {
  const { tools: _t, apps: _a, files: _f, ...rest } = agentPolicy(value);
  return rest;
}
/** @param {Agent} before @param {Agent} after @param {Set<string>} lostGroups */
function retainPilotPolicy(before, after, lostGroups) {
  const oldMemory = before.functionalAgents?.memory;
  const pilot = oldMemory?.pilot;
  if (!pilot || !after.functionalAgents) return after;
  const groups = pilot.groups.filter((id) => !lostGroups.has(id));
  if (groups.length === pilot.groups.length) return after;
  const { pilot: _pilot, ...memory } = oldMemory;
  const expected =
    groups.length || after.memoryRecall
      ? { ...memory, pilot: { ...pilot, groups } }
      : memory;
  // A trial entry for a revoked group must be removed in the same save.
  // Compare the rest of the memory policy under the existing role-wide rules.
  if (!isDeepStrictEqual(after.functionalAgents.memory, expected)) return after;
  return {
    ...after,
    functionalAgents: { ...after.functionalAgents, memory: oldMemory },
  };
}

/** @param {Configuration} before @param {Configuration} after */
function groupAdmissionImpact(before, after) {
  const previous = new Map(before.agents.map((a) => [a.id, a]));
  /** @type {Map<string, Set<string>>} */
  const revokedGroups = new Map();
  let groupsChanged = false;
  const agents = after.agents.map((a) => {
    const old = previous.get(a.id);
    if (
      !old ||
      isDeepStrictEqual(unordered(old.allow.groups), unordered(a.allow.groups))
    )
      return a;
    groupsChanged = true;
    const lost = new Set(
      old.allow.groups.filter((id) => !allowed(a, "group:" + id, after)),
    );
    if (lost.size) revokedGroups.set(a.id, lost);
    return retainPilotPolicy(old, a, lost);
  });
  const groupAdmissionOnly =
    groupsChanged &&
    isDeepStrictEqual(before, {
      ...after,
      agents: agents.map((a) => ({
        ...a,
        allow: {
          ...a.allow,
          groups: previous.get(a.id)?.allow.groups ?? a.allow.groups,
        },
      })),
    });
  return { agents, revokedGroups, groupAdmissionOnly };
}

/** Scheduling rates affect future opportunities without revoking a live turn.
 * @param {Configuration} before @param {Configuration} after */
export function configImpact(before, after) {
  const connectionIds = changed(
    before.connections,
    after.connections,
    connectionOperational,
  );
  if (before.mode !== after.mode)
    for (const c of [...before.connections, ...after.connections])
      connectionIds.add(c.id);
  const backendIds = changed(
    before.backends,
    after.backends,
    backendSessionConfig,
  );
  const { agents, revokedGroups, groupAdmissionOnly } = groupAdmissionImpact(
    before,
    after,
  );
  const agentIds = changed(before.agents, agents, agentPolicy);
  const backendAgentIds = changed(before.agents, agents, backendPolicy);
  const {
    agents: _a,
    connections: _c,
    backends: _b,
    port: _p,
    globalPaused: _g,
    chatBlockedWords: _chatBlockedWords,
    privateLikeGroups: _privateLikeGroups,
    peerLimit: _peerLimit,
    homeSocial: _homeSocial,
    gaia: _gaia,
    desktopHome: _desktopHome,
    sharedWorkspaces: _sharedWorkspaces,
    workspaceCreation: _creation,
    ...oldGlobal
  } = before;
  const {
    agents: _na,
    connections: _nc,
    backends: _nb,
    port: _np,
    globalPaused: _ng,
    chatBlockedWords: _newChatBlockedWords,
    privateLikeGroups: _newPrivateLikeGroups,
    peerLimit: _newPeerLimit,
    homeSocial: _newHomeSocial,
    gaia: _newGaia,
    desktopHome: _newDesktopHome,
    sharedWorkspaces: _newSharedWorkspaces,
    workspaceCreation: _newCreation,
    ...newGlobal
  } = after;
  if (!isDeepStrictEqual(before.workspaceCreation, after.workspaceCreation)) {
    for (const policy of [before.workspaceCreation, after.workspaceCreation])
      for (const id of policy?.roles ?? []) agentIds.add(id);
  }
  const oldWs = new Map((before.sharedWorkspaces || []).map((w) => [w.id, w]));
  const newWs = new Map((after.sharedWorkspaces || []).map((w) => [w.id, w]));
  for (const wsId of new Set([...oldWs.keys(), ...newWs.keys()])) {
    const a = oldWs.get(wsId),
      b = newWs.get(wsId);
    /** @param {Configuration["sharedWorkspaces"][number] | undefined} w */
    const perm = (w) =>
      w
        ? {
            enabled: w.enabled,
            maintainerId: w.maintainerId,
            root: w.root,
            roles: unordered(w.roles),
            scopes: unordered(w.scopes),
            allowDelete: w.allowDelete,
            allowImportAsset: w.allowImportAsset,
            maxFileBytes: w.maxFileBytes,
            git: w.git,
          }
        : undefined;
    // Registering a new role project revokes nothing. Cancelling the creator would wait on its own tool call.
    if (
      !a &&
      b?.maintainerId &&
      after.workspaceCreation?.roles.includes(b.maintainerId)
    )
      continue;
    if (isDeepStrictEqual(perm(a), perm(b))) continue;
    const allRoles = (a && !a.roles.length) || (b && !b.roles.length);
    const targeted = new Set([...(a?.roles || []), ...(b?.roles || [])]);
    for (const agent of [...before.agents, ...after.agents]) {
      if (allRoles || targeted.has(agent.id)) agentIds.add(agent.id);
    }
  }
  const globalChanged = !isDeepStrictEqual(oldGlobal, newGlobal);
  const identityConnections = changed(
    before.connections,
    after.connections,
    connectionIdentity,
  );
  const drainAgentIds = new Set();
  for (const id of new Set(
    [...before.agents, ...after.agents].map((a) => a.id),
  )) {
    const a =
      after.agents.find((a) => a.id === id) ||
      before.agents.find((a) => a.id === id);
    if (!a) continue;
    const nativeChanged = !isDeepStrictEqual(
      agentBackend(before, id),
      agentBackend(after, id),
    );
    const nativeAuthorityChanged =
      globalChanged ||
      (a.connectionId && identityConnections.has(a.connectionId)) ||
      nativeChanged;
    if (nativeAuthorityChanged) {
      agentIds.add(id);
      backendAgentIds.add(id);
    } else if (
      !agentIds.has(id) &&
      a.connectionId &&
      connectionIds.has(a.connectionId)
    ) {
      agentIds.add(id);
      drainAgentIds.add(id);
    }
  }
  const intervalIds = after.agents
    .filter(
      (a) =>
        before.agents.find((b) => b.id === a.id)?.subject.intervalMs !==
        a.subject.intervalMs,
    )
    .map((a) => a.id);
  const resetBanter =
    !isDeepStrictEqual(before.peerLimit, after.peerLimit) ||
    !isDeepStrictEqual(
      before.connections.map((c) => c.accountId),
      after.connections.map((c) => c.accountId),
    );
  // Pausing cancels work; resuming refreshes due work. Neither restarts backends.
  const paused = new Set(),
    resumed = new Set();
  for (const a of after.agents) {
    const was = before.agents.find((b) => b.id === a.id)?.paused;
    if (
      (!before.globalPaused && after.globalPaused) ||
      (a.paused && was === false)
    )
      paused.add(a.id);
    if (
      (before.globalPaused && !after.globalPaused) ||
      (!a.paused && was === true)
    )
      resumed.add(a.id);
  }
  // A transaction containing revocation or pause keeps the immediate safety path.
  if (
    revokedGroups.size ||
    paused.size ||
    [...agentIds].some((id) => !drainAgentIds.has(id))
  )
    drainAgentIds.clear();
  return {
    revokedGroups,
    groupAdmissionOnly,
    drainAgentIds,
    agentIds,
    backendAgentIds,
    connectionIds,
    backendIds,
    intervalIds,
    paused,
    resumed,
    resetBanter,
    restartRequired: before.port !== after.port,
  };
}
