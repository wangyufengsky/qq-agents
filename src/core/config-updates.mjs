import { isDeepStrictEqual } from "node:util";
import { gatewayChange } from "./gateway-migration.mjs";
import { setChatBlockedWords } from "../memory/chat-word-mask.mjs";
import { refreshRhythm } from "./rhythm.mjs";
import { isPrivateLikeGroup, validateConfig } from "./config.mjs";
import { configImpact, changedConfigFields } from "./config-impact.mjs";
import {
  memoryAgentDefinition,
  retainFunctionalConfigVersion,
} from "./functional-agents.mjs";
import { waitForDrain } from "../updates/drain.mjs";
import { SUBJECT } from "./lifecycle.mjs";
import { BanterCoordinator } from "../../vendor/local-bridge/banter.mjs";

function gaiaResidents({ agents, gaia }) {
  return new Set(
    agents.map(({ id }) => id).filter((id) => gaia?.avatarRoles.includes(id)),
  );
}

async function drainConnections(runtime, admitted, extra = () => 0) {
  const connectionIds = runtime.reconfiguringConnections;
  const contexts = new Set(
    [...runtime.capabilities.values(), ...runtime.running.values()].filter(
      admitted,
    ),
  );
  const pending = new Set(
    [...contexts].filter((ctx) => ctx.done).map((ctx) => ctx.done),
  );
  for (const promise of pending) {
    const done = () => pending.delete(promise);
    promise.then(done, done);
  }
  const controller = new AbortController();
  runtime.configDrain = {
    connectionIds,
    contexts,
    controller,
    deadline:
      Math.max(Date.now(), ...[...contexts].map((ctx) => ctx.expires)) + 40000,
  };
  try {
    await waitForDrain(
      async () => ({
        active: true,
        deadline: runtime.configDrain.deadline,
        pending:
          extra() +
          pending.size +
          [...contexts].filter(
            (ctx) => !ctx.done && runtime.capabilities.has(ctx.token),
          ).length +
          [...connectionIds].filter((id) => runtime.sendChains.has(id)).length,
      }),
      controller.signal,
    );
  } catch (error) {
    controller.signal.throwIfAborted();
    if (error.message === "UPDATE_DRAIN_TIMEOUT")
      throw Error("CONFIG_DRAIN_TIMEOUT", { cause: error });
    throw error;
  }
}
export async function commitConfig(runtime, next, revision) {
  if (runtime.closed) throw Error("RUNTIME_CLOSING");
  if (runtime.configChanging) throw Error("CONFIG_CONFLICT");
  next = validateConfig(next);
  if (revision !== runtime.configStore.revision) throw Error("CONFIG_CONFLICT");
  const before = runtime.config;
  const route = gatewayChange(before, next);
  if (route)
    return runtime.gatewayRoutes.replace(
      route,
      next,
      revision,
      drainConnections,
    );
  const impact = configImpact(before, next);
  const {
    agentIds,
    connectionIds,
    backendIds,
    groupAdmissionOnly,
    revokedGroups,
  } = impact;
  const npcOnlyBackends = new Set();
  if (
    JSON.stringify(before.gaia.npcModel) !== JSON.stringify(next.gaia.npcModel)
  )
    for (const { gaia } of [before, next]) {
      const id = gaia.npcModel?.backendId;
      if (
        id &&
        ![...before.agents, ...next.agents].some(
          ({ backendId }) => backendId === id,
        )
      )
        npcOnlyBackends.add(id);
    }
  let revokedGroupScopes = 0;
  const affectedBackends = new Set(
    [before, next].flatMap((config) =>
      config.agents
        .filter((a) => agentIds.has(a.id))
        .flatMap((a) => {
          const memory = memoryAgentDefinition(a, config);
          return memory?.enabled && memory.backendId
            ? [a.backendId, memory.backendId]
            : [a.backendId];
        }),
    ),
  );
  for (const id of new Set([
    ...affectedBackends,
    ...backendIds,
    ...npcOnlyBackends,
  ]))
    if (runtime.backendConnections.operations.has(id))
      throw Error("BACKEND_OPERATION_IN_PROGRESS");
  for (const id of connectionIds)
    if (runtime.lifecycle?.owned.has(id))
      throw Error("STOP_MANAGED_QQ_PROCESSES_BEFORE_CONFIG_EDIT");
  const finishing = [
    ...new Set([...runtime.capabilities.values(), ...runtime.running.values()]),
  ]
    .filter((ctx) => agentIds.has(ctx.agentId) && ctx.done)
    .map((ctx) => ctx.done);
  // A changed ordinary DSH route could claim the port of an outstanding lease.
  const dshRoutesChanged = [...before.backends, ...next.backends].some(
    (backend) => backend.type === "dsh" && backendIds.has(backend.id),
  );
  for (const lease of runtime.backendConnections.functionalBackendLeases) {
    if (
      dshRoutesChanged ||
      agentIds.has(lease.roleId) ||
      backendIds.has(lease.parentBackendId)
    )
      finishing.push(lease.done);
  }
  runtime.configChanging = true;
  runtime.configChangesGroupAdmissionOnly = groupAdmissionOnly;
  let settle;
  // Lets a safety control (pause) wait out this commit instead of failing.
  runtime.configSettled = new Promise((resolve) => (settle = resolve));
  runtime.reconfiguringAgents = agentIds;
  runtime.reconfiguringConnections = connectionIds;
  let failed = false;
  const report = (cause, retry) => {
    failed = true;
    if (retry) runtime.retiredResources.add(retry);
    runtime.diagnostics.report(Error("CONFIG_RECONFIGURE_FAILED", { cause }), {
      component: "config",
    });
  };
  const apply = async (fn, resource = false) => {
    try {
      await fn();
    } catch (cause) {
      report(cause, resource ? fn : null);
    }
  };
  try {
    runtime.syncGardenClock();
    if (impact.drainAgentIds.size) {
      await drainConnections(runtime, (ctx) =>
        impact.drainAgentIds.has(ctx.agentId),
      );
      runtime.configDrain = null;
    }
    const oldResidents = gaiaResidents(before);
    const nextResidents = gaiaResidents(next);
    // Joining must not resurrect unfinished work after an interrupted or failed
    // cleanup of a prior departure, even if the world remained disabled.
    runtime.gaia.settleDepartures(
      [...nextResidents].filter((id) => !oldResidents.has(id)),
    );
    // Settle bodies already expired under the old policy before extending it.
    if (next.homeSocial.retentionDays > before.homeSocial.retentionDays)
      runtime.homeSocial.pruneBodies();
    // Commit before revoking permissions; a failed disk write leaves old work usable.
    const saved = runtime.configStore.save(next, revision);
    // Change only the auxiliary client, and only after the durable save.
    for (const c of saved.connections) {
      if (c.gateway !== "milky" || connectionIds.has(c.id)) continue;
      const old = before.connections.find((row) => row.id === c.id);
      if (!isDeepStrictEqual(old?.satori, c.satori)) {
        runtime.connectionRecovery.login.states.delete(c.id);
        runtime.transports.get(c.id)?.configureSatori?.(c.satori);
      }
    }
    runtime.projectWork.recheck();
    try {
      runtime.gaia.settleDepartures(
        [...oldResidents].filter((id) => !nextResidents.has(id)),
      );
    } catch (cause) {
      report(cause);
    }
    setChatBlockedWords(runtime.memory.db, saved.chatBlockedWords);
    runtime.desktopVisits.refresh?.();
    if (groupAdmissionOnly) retainFunctionalConfigVersion(before, saved);
    else runtime.functionalDelegation?.invalidate();
    for (const [id, groups] of revokedGroups) {
      const changes = changedConfigFields(before, next, id);
      for (const group of groups) {
        revokedGroupScopes++;
        const conversation = "group:" + group;
        finishing.push(
          apply(() =>
            runtime.cancelConversation(
              id,
              conversation,
              "configuration",
              changes,
            ),
          ),
        );
        finishing.push(
          apply(() => runtime.conversations.revokeAdmission(id, conversation)),
        );
      }
    }
    refreshRhythm(runtime, before, next);
    for (const [token, ctx] of runtime.capabilities)
      if (agentIds.has(ctx.agentId)) {
        runtime.abortContext(
          ctx,
          "configuration",
          changedConfigFields(before, next, ctx.agentId),
        );
        runtime.capabilities.delete(token);
      }
    for (const ctx of runtime.running.values())
      if (agentIds.has(ctx.agentId))
        runtime.abortContext(
          ctx,
          "configuration",
          changedConfigFields(before, next, ctx.agentId),
        );
    for (const key of runtime.pending.keys())
      if (agentIds.has(key.split("|")[0])) runtime.pending.delete(key);
    await apply(() => {
      // Drop ordinary wakes created under the old group policy without replacing sessions
      // or resetting budgets. Delivery rechecks current admission even for active turns.
      for (const group of new Set([
        ...(before.privateLikeGroups || []),
        ...next.privateLikeGroups,
      ])) {
        const conversation = "group:" + group;
        if (
          isPrivateLikeGroup(before, conversation) ===
          isPrivateLikeGroup(next, conversation)
        )
          continue;
        runtime.banter.groups.delete(group);
        for (const a of next.agents) {
          const mem = runtime.memory.bind(a.id),
            state = mem.state(conversation);
          // Pre-switch arrivals are not new peer opportunities, including messages
          // read by a still-active turn while the ordinary policy was in effect.
          state.peerReplyInputSeq = Math.max(
            state.peerReplyInputSeq || 0,
            state.lastReceivedSeq || 0,
          );
          state.pendingWakes = (state.pendingWakes || []).filter(
            (wake) => wake.taskRunId || wake.intentId,
          );
          delete state.wakeBatchAt;
          delete state.wakeBatchSenders;
          if (!state.pendingWakes.length) delete state.wakeDueAt;
          mem.setState(conversation, state);
        }
      }
    });
    await apply(() => {
      for (const a of next.agents) {
        const previous = before.agents.find((role) => role.id === a.id);
        // A fresh opt-in must not revive checks persisted before it was enabled.
        if (
          previous?.behavior.replyCheckEnabled !== a.behavior.replyCheckEnabled
        )
          runtime.conversations.clearReplyChecks(a.id);
      }
    });
    await apply(() => runtime.home.syncAgents());
    await Promise.all(
      [...impact.paused].map((id) =>
        apply(() =>
          runtime.cancel(
            id,
            next.globalPaused ? "global-pause" : "agent-pause",
          ),
        ),
      ),
    );
    for (const id of agentIds) {
      runtime.operations.revoke(id, false);
      const a = next.agents.find((a) => a.id === id);
      if (a)
        await apply(() =>
          runtime.memory.bind(id).identity.initialize(a, runtime.now()),
        );
      if (!impact.backendAgentIds.has(id)) continue;
      const backend = runtime.backends.get(id);
      runtime.backends.delete(id);
      if (backend) await apply(() => backend.close?.(), true);
    }
    await Promise.allSettled(finishing);
    for (const id of new Set([...backendIds, ...npcOnlyBackends]))
      runtime.backendConnections.states.delete(id);
    // Preserve other agents' health observations on a shared backend.
    for (const state of runtime.backendConnections.states.values())
      state.agents = state.agents.filter((a) => !agentIds.has(a.id));
    for (const id of impact.intervalIds)
      await apply(() => {
        const m = runtime.memory.bind(id),
          state = m.state(SUBJECT);
        if (state.nextCheckNote) return;
        m.setState(SUBJECT, {
          ...state,
          nextCheckAt:
            (state.lastOpportunityAt || runtime.now()) +
            runtime.agent(id).subject.intervalMs,
        });
      });
    for (const id of connectionIds) {
      // reconnectRequired: an edited connection waits for a manual connect.
      runtime.connectionRecovery.disarm(id);
      const transport = runtime.transports.get(id);
      runtime.transports.delete(id);
      if (transport) await apply(() => transport.close(), true);
    }
    if (impact.resetBanter)
      runtime.banter = new BanterCoordinator({
        botIds: next.connections.map((c) => c.accountId),
        ...next.peerLimit,
      });
    // No await between the final refresh and lifting the per-agent gates.
    for (const id of new Set([...agentIds, ...impact.resumed])) {
      try {
        runtime.memory.due.rebuild(id);
      } catch (cause) {
        report(cause);
      }
    }
    return {
      saved: true,
      affectedAgents: [...agentIds],
      revokedGroupScopes,
      reconnectRequired: connectionIds.size > 0,
      reconnectConnections: [...connectionIds].filter((id) =>
        next.connections.some((c) => c.id === id && c.enabled),
      ),
      restartRequired: impact.restartRequired,
      ...(failed ? { warnings: ["CONFIG_RECONFIGURE_FAILED"] } : {}),
    };
  } finally {
    runtime.configDrain = null;
    runtime.reconfiguringAgents = new Set();
    runtime.reconfiguringConnections = new Set();
    runtime.configChanging = false;
    runtime.configChangesGroupAdmissionOnly = false;
    settle();
    runtime.syncGaia();
  }
}
