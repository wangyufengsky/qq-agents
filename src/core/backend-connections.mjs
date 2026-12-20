import { createDshClient } from "../backends/dsh-desktop.mjs";
import { looksLikeDsh } from "../../vendor/dsh-qq/dsh-endpoint.mjs";
import { z } from "zod";
import { backendCapabilities } from "../backends/capabilities.mjs";
import { supportsIndependentNpc } from "../gaia/astral-npc-model-policy.mjs";
import { backendRequestConfig } from "../backends/session-contract.mjs";
import { waitForDrain } from "../updates/drain.mjs";
import {
  memoryModelSelection,
  recallBackendForRole,
  roleBackendConfig,
} from "./functional-agents.mjs";
import {
  discoverDshInstances,
  localDshUrl,
  selectDshInstance,
} from "../backends/dsh-discovery.mjs";

const request = z
  .object({
    id: z.string().min(1),
    action: z.enum(["check", "recover", "discover", "settings"]),
    candidateId: z.string().max(300).optional(),
    autoReconnect: z.boolean().optional(),
  })
  .strict();
const known = new Set([
  "ACP_NOT_FOUND",
  "ACP_LOGIN_REQUIRED",
  "ACP_PROTOCOL_ERROR",
  "ANTIGRAVITY_NOT_FOUND",
  "ANTIGRAVITY_LOGIN_REQUIRED",
  "ANTIGRAVITY_PROBE_FAILED",
  "ANTIGRAVITY_PROFILE_UNSAFE",
  "ANTIGRAVITY_GIT_REQUIRED",
  "ANTIGRAVITY_WORKSPACE_UNSAFE",
  "DSH_NOT_READY",
  "DSH_NOT_FOUND",
  "DSH_PAIRING_REQUIRED",
  "DSH_RECOVERY_STATE_UNVERIFIED",
  "DSH_INSTANCE_UNAVAILABLE",
  "DSH_SELECTION_REQUIRED",
  "DSH_STREAM_ENDED",
  "DSH_STREAM_FAILED",
  "DSH_STREAM_TIMEOUT",
  "CODEX_DISCONNECTED",
  "CODEX_PROCESS_EXITED",
  "CODEX_NOT_CONNECTED",
  "CODEX_DEDICATED_LOGIN_REQUIRED",
  "OPENAI_API_KEY_ENV_MISSING",
  "OPENAI_AUTH_FAILED",
  "OPENAI_UNREACHABLE",
  "BACKEND_MODEL_UNAVAILABLE",
  "BACKEND_NO_AGENTS",
  "BACKEND_PROBE_FAILED",
  "BACKEND_RECOVERY_FAILED",
  "BACKEND_DRAIN_TIMEOUT",
]);
export const isConnectionFailure = (error) => known.has(error?.message);
export const connectionError = (e) =>
  known.has(e?.message) ? e.message : "BACKEND_PROBE_FAILED";
function failureState(code) {
  return code === "DSH_PAIRING_REQUIRED" ||
    code === "CODEX_DEDICATED_LOGIN_REQUIRED" ||
    code === "ACP_LOGIN_REQUIRED" ||
    code === "ANTIGRAVITY_LOGIN_REQUIRED" ||
    code === "OPENAI_AUTH_FAILED" ||
    code === "OPENAI_API_KEY_ENV_MISSING"
    ? "login-required"
    : code === "DSH_SELECTION_REQUIRED"
      ? "selection-required"
      : "disconnected";
}
const FUNCTIONAL_SLOTS_PER_ROLE = 2;
const FUNCTIONAL_SLOTS_PER_BACKEND = 3;

function fixedDshPort(config) {
  if (!config?.baseUrl || config.recovery?.dshInstance) return null;
  try {
    return new URL(localDshUrl(config.baseUrl)).port || null;
  } catch {
    return null;
  }
}
export class BackendConnections {
  constructor(
    runtime,
    { discover = discoverDshInstances, probeRecallHost = looksLikeDsh } = {},
  ) {
    this.runtime = runtime;
    this.discover = discover;
    this.probeRecallHost = probeRecallHost;
    this.states = new Map();
    this.operations = new Map();
    this.blocked = new Set();
    this.drainingContexts = new Set();
    this.functionalBackendLeases = new Set();
    this.functionalBackendQuarantinedPorts = new Set();
  }
  config(id) {
    const b = this.runtime.config.backends.find((x) => x.id === id);
    if (!b) throw Error("UNKNOWN_BACKEND");
    return b;
  }
  agents(id) {
    return this.runtime.config.agents.filter((a) => a.backendId === id);
  }
  state(id) {
    if (!this.states.has(id))
      this.states.set(id, {
        state: "unchecked",
        error: null,
        checkedAt: null,
        attempts: 0,
        nextRetryAt: null,
        agents: [],
      });
    return this.states.get(id);
  }
  snapshot(id) {
    const config = this.config(id),
      s = this.state(id);
    return {
      id,
      type: config.type,
      ...s,
      autoReconnect: config.recovery?.autoReconnect === true,
      dshInstance: config.recovery?.dshInstance || null,
      capabilities:
        config.dshMode === "cli"
          ? { ...backendCapabilities(config.type), compaction: false }
          : backendCapabilities(config.type),
    };
  }
  list() {
    return this.runtime.config.backends.map((b) => this.snapshot(b.id));
  }
  reservedEndpoint(url) {
    const port = fixedDshPort({ baseUrl: url });
    return Boolean(
      port &&
      this.runtime.config.backends.some(
        (item) => item.functionalAgentOnly && fixedDshPort(item) === port,
      ),
    );
  }
  npcAdapter(config) {
    const adapter = this.runtime.backendFactory(
      { ...config, toolServers: [] },
      { id: "astral-npc", backendId: config.id },
    );
    if (config.type === "dsh")
      adapter.reservedEndpoint = (url) => this.reservedEndpoint(url);
    return adapter;
  }
  manualProbeConfig(config) {
    return (
      this.npcProbeConfig(config) ??
      (["opencode2", "claude"].includes(config.type) ? config : undefined)
    );
  }
  npcProbeConfig(config) {
    const selected = this.runtime.config.gaia.npcModel;
    if (selected?.backendId === config.id && supportsIndependentNpc(config))
      return {
        ...config,
        model: selected.model,
        provider: selected.provider ?? config.provider,
        ...((config.dshMode === "cli" ||
          config.type === "opencode2" ||
          config.type === "claude") && { effort: "" }),
      };
  }
  adapter(a) {
    if (this.runtime.closed) throw Error("BACKEND_RECOVERY_FAILED");
    if (this.runtime.reconfiguringAgents.has(a.id))
      throw Error("CONFIG_CONFLICT");
    let b = this.runtime.backends.get(a.id);
    if (!b) {
      const config = this.config(a.backendId);
      b = this.runtime.backendFactory(roleBackendConfig(a, config), a);
      if (config.type === "dsh")
        b.reservedEndpoint = (url) => this.reservedEndpoint(url);
      this.runtime.backends.set(a.id, b);
      b.onDisconnect = (error) => {
        if (
          this.runtime.backends.get(a.id) === b &&
          !this.blocked.has(a.id) &&
          !this.runtime.closed
        ) {
          this.failed(a.backendId, error);
          const row = this.state(a.backendId).agents.find((x) => x.id === a.id);
          if (row)
            Object.assign(row, {
              state: "disconnected",
              error: connectionError(error),
            });
        }
      };
    }
    // Compatible per-request settings must reach a retained adapter as well.
    if (b.config) {
      const config = this.config(a.backendId);
      b.config = {
        ...b.config,
        ...backendRequestConfig(roleBackendConfig(a, config)),
      };
    }
    return b;
  }
  acquireFunctionalBackend(role, definition) {
    const r = this.runtime,
      parentBackendId = role.backendId,
      backendId = definition.backendId,
      config = r.config.backends.find((item) => item.id === backendId);
    if (!config) throw Error("FUNCTIONAL_AGENT_BACKEND_UNAVAILABLE");
    if (
      (!(config.type === "dsh" && config.preset === "qq-unified") &&
        !(config.type === "opencode2" && definition.kind === "memory")) ||
      config.functionalAgentOnly !== true ||
      r.config.agents.some((agent) => agent.backendId === backendId)
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNSUPPORTED");
    if (
      r.closed ||
      (r.configChanging && !r.configChangesGroupAdmissionOnly) ||
      this.blocked.has(role.id) ||
      this.operations.has(parentBackendId) ||
      (this.operations.has(backendId) &&
        this.operations.get(backendId).key !== "check")
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNAVAILABLE");
    const state = this.states.get(backendId);
    if (
      state &&
      !["ready", "unchecked"].includes(state.state) &&
      state.error !== "DSH_INSTANCE_UNAVAILABLE" &&
      state.error !== "BACKEND_NO_AGENTS"
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNAVAILABLE");
    if (
      [...this.functionalBackendLeases].filter(
        (lease) => lease.roleId === role.id,
      ).length >= FUNCTIONAL_SLOTS_PER_ROLE
    )
      throw Error("FUNCTIONAL_AGENT_BUSY");

    // A dedicated profile keeps its model defaults separate. Ordinary dynamic
    // discovery also excludes its port, including during reconnect.
    const acp = config.type === "opencode2";
    const port = fixedDshPort(config);
    if (
      !acp &&
      (!port ||
        this.functionalBackendQuarantinedPorts.has(port) ||
        r.config.backends.some(
          (item) => !item.functionalAgentOnly && fixedDshPort(item) === port,
        ) ||
        [...r.backends.values()].some(
          (backend) => fixedDshPort({ baseUrl: backend.endpoint }) === port,
        ))
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNAVAILABLE");
    if (
      [...this.functionalBackendLeases].filter((lease) =>
        acp ? lease.backendId === backendId : lease.port === port,
      ).length >= FUNCTIONAL_SLOTS_PER_BACKEND
    )
      throw Error("FUNCTIONAL_AGENT_BUSY");
    const modelSelection = memoryModelSelection(definition, config);
    if (
      !modelSelection.model ||
      (acp
        ? modelSelection.model !== config.model || modelSelection.provider
        : !modelSelection.provider)
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNAVAILABLE");
    let backend;
    try {
      backend = r.backendFactory(
        { ...config, toolServers: [] },
        { ...role, backendId },
      );
    } catch (cause) {
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNAVAILABLE", { cause });
    }
    const { promise: done, resolve } = Promise.withResolvers();
    const lease = { roleId: role.id, backendId, parentBackendId, port, done };
    this.functionalBackendLeases.add(lease);
    let closing;
    return {
      backend,
      backendType: config.type,
      modelSelection,
      // The caller holds this lease until the native invocation settles. An
      // dedicated adapter never replaces or closes the role's ordinary adapter.
      release: () =>
        (closing ??= Promise.resolve()
          .then(() => {
            if (!acp && backend.functionalSessionUnverified)
              this.functionalBackendQuarantinedPorts.add(port);
            return backend.close?.();
          })
          .catch((cause) => {
            throw Error("FUNCTIONAL_AGENT_BACKEND_UNAVAILABLE", { cause });
          })
          .finally(() => {
            this.functionalBackendLeases.delete(lease);
            resolve();
          })),
    };
  }
  functionalBackendWork(id) {
    return [...this.functionalBackendLeases.values()]
      .filter((lease) => lease.backendId === id || lease.parentBackendId === id)
      .map((lease) => lease.done);
  }
  failed(id, error) {
    const s = this.state(id),
      code = connectionError(error);
    s.state = failureState(code);
    s.error = code;
    s.checkedAt = this.runtime.now();
    s.nextRetryAt ??= this.runtime.now() + 5000;
  }
  succeeded(id) {
    const s = this.state(id);
    s.state = "ready";
    s.error = null;
    s.checkedAt = this.runtime.now();
    s.attempts = 0;
    s.nextRetryAt = null;
  }
  async probe(id) {
    const config = this.config(id);
    if (config.functionalAgentOnly && config.type === "dsh") {
      const port = fixedDshPort(config);
      if (!port || this.functionalBackendQuarantinedPorts.has(port))
        throw Error("DSH_RECOVERY_STATE_UNVERIFIED");
      if (!(await this.probeRecallHost(localDshUrl(config.baseUrl))))
        throw Error("DSH_INSTANCE_UNAVAILABLE");
      this.succeeded(id);
      return this.snapshot(id);
    }
    const agents = this.agents(id),
      results = [];
    if (!agents.length) {
      const npcConfig = this.manualProbeConfig(config);
      if (!npcConfig) throw Error("BACKEND_NO_AGENTS");
      const backend = this.npcAdapter(npcConfig);
      try {
        await backend.health(
          config.type === "dsh" ? { routable: true } : undefined,
        );
      } finally {
        await backend.close?.();
      }
    }
    for (const a of agents) {
      const b = this.adapter(a);
      try {
        const health = b.health
          ? await b.health()
          : { models: await b.models() };
        if (!Array.isArray(health.models)) throw Error("BACKEND_PROBE_FAILED");
        results.push({
          id: a.id,
          state: "ready",
          error: null,
          modelCount: health.models.length,
          endpoint: health.endpoint || null,
        });
      } catch (error) {
        results.push({
          id: a.id,
          state: failureState(connectionError(error)),
          error: connectionError(error),
        });
      }
    }
    this.state(id).agents = results;
    const failed = results.find((x) => x.error);
    if (failed) throw Error(failed.error);
    this.succeeded(id);
    return this.snapshot(id);
  }
  single(id, key, fn) {
    if (this.runtime.closed) throw Error("RUNTIME_CLOSING");
    if (this.runtime.configChanging) throw Error("CONFIG_CONFLICT");
    const pending = this.operations.get(id);
    if (pending) {
      if (pending.key !== key) throw Error("BACKEND_OPERATION_IN_PROGRESS");
      return pending.promise;
    }
    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.operations.get(id)?.promise === promise)
          this.operations.delete(id);
      });
    this.operations.set(id, { key, promise });
    return promise;
  }
  async check(id) {
    return this.single(id, "check", async () => {
      try {
        return await this.probe(id);
      } catch (error) {
        this.failed(id, error);
        return this.snapshot(id);
      }
    });
  }
  async recover(id, { candidateId, automatic = false } = {}) {
    return this.single(id, "recover:" + (candidateId || ""), async () => {
      const r = this.runtime,
        config = this.config(id),
        agents = this.agents(id),
        state = this.state(id);
      state.state = "recovering";
      state.error = null;
      let selected;
      try {
        if (!agents.length && !this.manualProbeConfig(config))
          throw Error("BACKEND_NO_AGENTS");
        // A pinned NPC endpoint can be probed directly when it comes back up.
        const retryFixedNpcEndpoint =
          automatic &&
          !agents.length &&
          config.baseUrl &&
          !config.recovery?.dshInstance;
        if (
          config.type === "dsh" &&
          config.dshMode !== "cli" &&
          !retryFixedNpcEndpoint
        ) {
          const candidates = await this.discover({
            configuredUrl: config.baseUrl,
          });
          if (
            candidates.some(
              ({ id, url }) => id === candidateId && this.reservedEndpoint(url),
            )
          )
            throw Error("DSH_SELECTION_REQUIRED");
          selected = selectDshInstance(
            config,
            candidates.filter(({ url }) => !this.reservedEndpoint(url)),
            candidateId,
            { automatic },
          );
          // Authenticate a new desktop before draining a working backend or saving the binding.
          if (
            selected.pairing &&
            candidateId &&
            config.recovery?.dshInstance !== selected.id
          ) {
            const client = createDshClient(selected, r.installationRoot);
            const catalog = await client.callUnary("models/catalog", {});
            if (
              !catalog.result?.ok ||
              !Array.isArray(catalog.result.value?.groups)
            )
              throw Error("BACKEND_PROBE_FAILED");
          }
        } else if (candidateId) throw Error("BACKEND_RECOVERY_FAILED");
        if (
          automatic &&
          (r.config.globalPaused ||
            r.closed ||
            (agents.length > 0 && agents.every((a) => r.agent(a.id).paused)) ||
            this.functionalBackendWork(id).length > 0 ||
            [...r.capabilities.values()].some((ctx) =>
              agents.some((a) => a.id === ctx.agentId),
            ))
        ) {
          state.state = "disconnected";
          state.attempts = Math.max(0, state.attempts - 1);
          state.nextRetryAt = r.now() + 5000;
          return this.snapshot(id);
        }
        for (const a of agents) this.blocked.add(a.id);
        const contexts = [
          ...new Set([...r.capabilities.values(), ...r.running.values()]),
        ].filter((ctx) => agents.some((a) => a.id === ctx.agentId));
        for (const ctx of contexts) this.drainingContexts.add(ctx);
        const pending = new Set([
          ...contexts.filter((ctx) => ctx.done).map((ctx) => ctx.done),
          ...this.functionalBackendWork(id),
        ]);
        for (const promise of pending) {
          const finished = () => pending.delete(promise);
          promise.then(finished, finished);
        }
        state.drainDeadline =
          Math.max(Date.now(), ...contexts.map((ctx) => ctx.expires)) + 40000;
        try {
          await waitForDrain(async () => {
            if (r.closed) throw Error("BACKEND_RECOVERY_FAILED");
            state.waitingForTurns =
              pending.size +
              contexts.filter(
                (ctx) => !ctx.done && r.capabilities.has(ctx.token),
              ).length;
            return {
              active: true,
              pending:
                state.waitingForTurns +
                new Set(
                  agents
                    .map((a) => a.connectionId)
                    .filter((id) => r.sendChains.has(id)),
                ).size,
              deadline: state.drainDeadline,
            };
          });
        } catch (error) {
          if (error.message === "UPDATE_DRAIN_TIMEOUT")
            throw Error("BACKEND_DRAIN_TIMEOUT", { cause: error });
          throw error;
        } finally {
          for (const ctx of contexts) this.drainingContexts.delete(ctx);
          delete state.waitingForTurns;
          delete state.drainDeadline;
        }
        await Promise.all(
          agents.map(async (a) => {
            const b = r.backends.get(a.id);
            await b?.close?.();
            if (r.backends.get(a.id) === b) r.backends.delete(a.id);
          }),
        );
        if (r.closed) throw Error("BACKEND_RECOVERY_FAILED");
        if (selected) {
          const next = structuredClone(r.config),
            target = next.backends.find((b) => b.id === id);
          target.recovery.dshInstance = selected.followsRestart
            ? selected.id
            : undefined;
          target.baseUrl = selected.followsRestart ? undefined : selected.url;
          r.configStore.save(next, r.configStore.revision);
        }
        const result = await this.probe(id);
        for (const a of agents)
          if (/^(BACKEND_|DSH_|CODEX_)/.test(r.faults.get(a.id) || ""))
            r.faults.delete(a.id);
        return result;
      } catch (error) {
        this.failed(id, error);
        return this.snapshot(id);
      } finally {
        for (const a of agents) this.blocked.delete(a.id);
      }
    });
  }
  async handle(input) {
    const args = request.parse(input),
      config = this.config(args.id),
      r = this.runtime;
    if (r.closed) throw Error("BACKEND_RECOVERY_FAILED");
    if (r.configChanging) throw Error("CONFIG_CONFLICT");
    if (r.config.mode !== "live") throw Error("ISOLATED_MODE");
    if (
      config.functionalAgentOnly &&
      args.action === "recover" &&
      args.candidateId
    )
      throw Error("DSH_SELECTION_REQUIRED");
    if (args.action === "discover") {
      if (config.type !== "dsh" || config.dshMode === "cli")
        throw Error("DSH_BACKEND_REQUIRED");
      return {
        candidates: (
          await this.discover({ configuredUrl: config.baseUrl })
        ).filter(
          ({ url }) =>
            config.functionalAgentOnly || !this.reservedEndpoint(url),
        ),
      };
    }
    if (args.action === "settings") {
      if (this.operations.has(args.id))
        throw Error("BACKEND_OPERATION_IN_PROGRESS");
      if (args.autoReconnect === undefined)
        throw Error("INVALID_BACKEND_SETTINGS");
      const next = structuredClone(r.config),
        target = next.backends.find((b) => b.id === args.id);
      target.recovery.autoReconnect = args.autoReconnect;
      r.configStore.save(next, r.configStore.revision);
      this.state(args.id).attempts = 0;
      this.state(args.id).nextRetryAt = null;
      return this.snapshot(args.id);
    }
    if (config.functionalAgentOnly) return this.check(args.id);
    if (args.action === "recover") {
      this.state(args.id).attempts = 0;
      return this.recover(args.id, { candidateId: args.candidateId });
    }
    return this.check(args.id);
  }
  tick() {
    const r = this.runtime;
    if (
      r.closed ||
      r.configChanging ||
      r.config.mode !== "live" ||
      r.config.globalPaused
    )
      return;
    for (const config of r.config.backends) {
      if (config.functionalAgentOnly) {
        const checkedAt = this.state(config.id).checkedAt;
        if (
          config.recovery?.autoReconnect &&
          !this.operations.has(config.id) &&
          (checkedAt === null || r.now() - checkedAt >= 30000) &&
          r.config.agents.some(
            (a) => !a.paused && recallBackendForRole(a, r.config) === config.id,
          )
        )
          r.trackJob(this.check(config.id), "backend:" + config.id);
        continue;
      }
      if (!config.recovery?.autoReconnect || this.operations.has(config.id))
        continue;
      const agents = this.agents(config.id);
      if (
        agents.length
          ? agents.every((a) => a.paused)
          : !this.npcProbeConfig(config)
      )
        continue;
      const s = this.state(config.id),
        now = r.now();
      if (
        ["login-required", "selection-required"].includes(s.state) ||
        s.attempts >= 3
      )
        continue;
      if (["unchecked", "ready"].includes(s.state)) {
        if (s.checkedAt !== null && now - s.checkedAt < 30000) continue;
        r.trackJob(this.check(config.id), "backend:" + config.id);
      } else if (now >= (s.nextRetryAt || 0)) {
        // A live turn is never interrupted by the automatic health monitor.
        if (
          this.functionalBackendWork(config.id).length > 0 ||
          [...r.capabilities.values()].some((ctx) =>
            agents.some((a) => a.id === ctx.agentId),
          )
        )
          continue;
        s.attempts++;
        s.nextRetryAt = now + [5000, 15000, 30000][s.attempts - 1];
        r.trackJob(
          this.recover(config.id, { automatic: true }),
          "backend:" + config.id,
        );
      }
    }
  }
  async drain() {
    await Promise.allSettled([
      ...[...this.operations.values()].map((x) => x.promise),
      ...[...this.functionalBackendLeases.values()].map((x) => x.done),
    ]);
  }
}
