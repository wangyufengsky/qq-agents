// @ts-check
import { loginBlocker } from "./readiness.mjs";
import { recallHealthHistory } from "../memory/recall-health.mjs";
import { recallBackendForRole } from "./functional-agents.mjs";
import { rhythmStatus } from "./rhythm.mjs";
import { sourceCounts } from "./outbound-policy.mjs";

// Explicit allowlist: capabilities and backend credentials never enter this view.
/** @param {any} runtime */
export function runtimeStatus(runtime) {
  const connections = runtime.config.connections.map(
    (/** @type {any} */ c) => ({
      id: c.id,
      connected: !!runtime.transports.get(c.id)?.connected,
      ...runtime.gatewayRoutes?.summary(c),
      ...(c.satori && { login: runtime.connectionRecovery.login.snapshot(c) }),
      process: runtime.lifecycle?.status(c.id),
      error: runtime.connectionFaults.get(c.id) || null,
      recovery: runtime.connectionRecovery.snapshot(c.id),
    }),
  );
  const worldPaused = runtime.gaia.hostState()?.paused;
  return {
    recentErrors: runtime.diagnostics.snapshot(),
    mode: runtime.config.mode,
    globalPaused: runtime.config.globalPaused,
    maintenance: runtime.maintenance.snapshot(),
    autoResume: runtime.autoResume.snapshot(),
    backends: runtime.backendConnections.list(),
    connections,
    agents: runtime.config.agents.map((/** @type {any} */ a) => {
      const c = runtime.config.connections.find(
        (/** @type {any} */ c) => c.id === a.connectionId,
      );
      const channel = connections.find(
        (/** @type {any} */ row) => row.id === c?.id,
      );
      const loginError = loginBlocker(c, channel);
      const recallBackendId = recallBackendForRole(a, runtime.config);
      let worldResident = null;
      if (runtime.worldResidents.enabled(a.id)) {
        if (!runtime.worldResidents.presence(a.id)) worldResident = "unbound";
        else if (worldPaused) worldResident = "paused";
        else {
          worldResident = runtime.worldResidents.status(a);
          if (
            worldResident === "available" &&
            runtime.worldResidents.resting(a.id)
          )
            worldResident = "resting";
        }
      }
      return {
        id: a.id,
        worldResident,
        ...(recallBackendId && {
          recallHealth: {
            backendId: recallBackendId,
            ...recallHealthHistory(runtime.memory.db, a.id),
          },
        }),
        paused: a.paused,
        rhythm: rhythmStatus(runtime, a),
        activeTurns: [...runtime.running.values()].filter(
          (c) => c.agentId === a.id,
        ).length,
        error: runtime.faults.get(a.id) || null,
        blockers: runtime.blockers(a),
        qqBlockers: !c
          ? []
          : !c.enabled
            ? ["CONNECTION_DISABLED"]
            : !channel?.connected
              ? ["QQ_NOT_CONNECTED"]
              : loginError
                ? [loginError]
                : [],
        unresolvedDeliveries: runtime.memory
          .bind(a.id)
          .unresolvedDeliveryCount(),
      };
    }),
    disclosureRequests: [...runtime.capabilities.values()]
      .filter((c) => runtime.currentDisclosure(c))
      .filter((c) =>
        c.disclosureRequest?.requestId
          ? !c.externalGrants?.has(c.disclosureRequest.requestId)
          : c.disclosureRequest?.records.some(
              (/** @type {string} */ id) => !c.grants.has(id),
            ),
      )
      .map((c) => ({
        approvalId: c.disclosureRequest.approvalId,
        agentId: c.agentId,
        conversation: c.conversation,
        reason: c.disclosureRequest.reason,
        requestId: c.disclosureRequest.requestId,
        request: c.disclosureRequest.request,
        sourceClasses: sourceCounts(runtime, c),
        records: c.disclosureRequest.requestId
          ? c.disclosureRequest.records
          : c.disclosureRequest.records.filter(
              (/** @type {string} */ id) => !c.grants.has(id),
            ),
        granted: [...c.grants],
      })),
  };
}
