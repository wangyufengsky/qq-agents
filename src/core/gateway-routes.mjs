import { randomUUID } from "node:crypto";
import { discardWakes } from "./conversations.mjs";
import { gatewayPreview } from "./gateway-migration.mjs";
import { retainFunctionalConfigVersion } from "./functional-agents.mjs";
import { knownErrorCodes } from "./error-codes.mjs";

const qq = (conversation) => /^(private|group):/.test(conversation);

// Keep cutover state in the selected world's database. A pending marker is
// durable before config is written, so a crash can only leave the channel held.
export class GatewayRoutes {
  constructor(runtime) {
    this.runtime = runtime;
    this.receiving = new Map();
    this.observing = new Set();
  }

  state(id) {
    return this.runtime.memory.db
      .prepare("SELECT * FROM qq_gateway_routes WHERE connection_id=?")
      .get(id);
  }
  summary(c) {
    const r = this.runtime;
    const route = this.state(c.id);
    if (c.gateway !== "milky" && !route) return {};
    const t = r.transports.get(c.id);
    const info = t?.gatewayInfo;
    const latest = r.memory.db
      .prepare(
        `SELECT d.updated_at FROM deliveries d JOIN events e
      ON e.agent_id=d.agent_id AND e.dedupe='send:'||d.request_id||':pending'
      WHERE d.status='sent' AND d.conversation=e.conversation AND e.connection_id=? AND e.sender_id=?
      AND coalesce(json_extract(e.payload,'$.messageNamespace'),'onebot')=?
      AND (d.message_id IS NOT NULL OR json_extract(e.payload,'$.actionKind')='file')
      ORDER BY d.updated_at DESC LIMIT 1`,
      )
      .get(c.id, c.accountId, c.messageIdNamespace);
    return {
      ...(c.satori && t?.satori && { satori: { ...t.satori.status } }),
      manualConnectRequired: this.manual(c.id),
      routeState: route?.phase ?? null,
      lastEventAt: t?.lastEventAt ?? null,
      lastConfirmedAt: latest?.updated_at ?? null,
      ...(info && {
        gatewayInfo: {
          implementation: info.implementation,
          implementationVersion: info.implementationVersion,
          protocolVersion: info.protocolVersion,
          accountMatches: info.accountMatches === true,
        },
      }),
    };
  }
  manual(id) {
    const row = this.state(id);
    if (!row) return false;
    const c = this.runtime.connection(id);
    return (
      row.phase !== "active" ||
      row.account_id !== c.accountId ||
      row.namespace !== c.messageIdNamespace ||
      row.gateway !== c.gateway
    );
  }
  hold(c, phase = "pending") {
    const db = this.runtime.memory.db;
    const seq = db
      .prepare(
        "SELECT coalesce(max(seq),0) AS seq FROM events WHERE connection_id=? AND direction='in'",
      )
      .get(c.id).seq;
    db.prepare(
      `INSERT OR REPLACE INTO qq_gateway_routes
      (connection_id,account_id,gateway,namespace,phase,previous_seq,switched_at,activated_at)
      VALUES(?,?,?,?,?,?,?,NULL)`,
    ).run(
      c.id,
      c.accountId,
      c.gateway,
      c.messageIdNamespace,
      phase,
      seq,
      this.runtime.now(),
    );
  }
  // The configuration file and SQLite have separate commit points. If the
  // bridge stopped after saving the file, finish holding the old wakes before
  // opening a socket. A retry sees no ordinary wakes and changes nothing.
  beforeConnect(c) {
    const row = this.state(c.id);
    if (
      row?.phase !== "pending" ||
      row.account_id !== c.accountId ||
      row.gateway !== c.gateway ||
      row.namespace !== c.messageIdNamespace
    )
      return;
    const r = this.runtime;
    const chats = r.memory.db.prepare(
      "SELECT conversation FROM runtime WHERE agent_id=?",
    );
    const scopes = r.config.agents
      .filter((a) => a.connectionId === c.id)
      .flatMap(({ id: agentId }) =>
        chats
          .all(agentId)
          .filter((s) => qq(s.conversation))
          .map(({ conversation }) => ({ agentId, conversation })),
      );
    this.holdWakes(c.id, scopes);
  }
  holdWakes(id, scopes, namespace) {
    const r = this.runtime;
    const held = [];
    r.memory.transaction(() => {
      for (const { agentId, conversation } of scopes) {
        const memory = r.memory.bind(agentId, { reconcileBoard: false });
        const state = memory.state(conversation);
        const ordinary = (state.pendingWakes ?? []).filter(
          (w) => !w.taskRunId && !w.intentId,
        );
        if (
          !ordinary.length &&
          !state.pendingWake &&
          !r.pending.has(agentId + "|" + conversation)
        )
          continue;
        memory.append({
          connectionId: id,
          conversation,
          kind: "gateway.held-wake",
          direction: "internal",
          status: "observed",
          dedupe: "gateway:held-wake:" + randomUUID(),
          payload: {
            messageNamespace: namespace,
            throughSeq: state.lastReceivedSeq ?? 0,
            count: Math.max(1, ordinary.length),
            sequences: ordinary.map((w) => w.seq).filter(Number.isSafeInteger),
          },
        });
        // Keep independent scheduled tasks and intentions, without allowing
        // an old incoming message to grant a new route a fresh reply.
        state.pendingWakes = (state.pendingWakes ?? []).filter(
          (w) => w.taskRunId || w.intentId,
        );
        delete state.pendingWake;
        if (!state.pendingWakes.length) discardWakes(state);
        memory.setState(conversation, state);
        held.push({ agentId, conversation });
      }
    });
    for (const { agentId, conversation } of held) {
      r.pending.delete(agentId + "|" + conversation);
      r.conversations.timing?.take(agentId, conversation, false);
    }
  }
  activate(c) {
    if (!this.manual(c.id)) return;
    this.runtime.memory.db
      .prepare(
        `UPDATE qq_gateway_routes SET phase='active',activated_at=?,account_id=?,gateway=?,namespace=?
      WHERE connection_id=?`,
      )
      .run(
        this.runtime.now(),
        c.accountId,
        c.gateway,
        c.messageIdNamespace,
        c.id,
      );
  }
  // QQ event times have second precision. Ambiguous arrivals at the handoff
  // boundary are retained as history without wake, command or read authority.
  historical(c, event) {
    const row = this.state(c.id);
    if (
      !row ||
      row.account_id !== c.accountId ||
      row.namespace !== c.messageIdNamespace
    )
      return false;
    return (
      row.phase !== "active" ||
      !event.timeKnown ||
      Date.parse(event.occurredAt) <= row.activated_at
    );
  }
  track(id, job) {
    const jobs = this.receiving.get(id) ?? new Set();
    this.receiving.set(id, jobs);
    jobs.add(job);
    const done = () => {
      jobs.delete(job);
      if (!jobs.size) this.receiving.delete(id);
    };
    job.then(done, done);
    return job;
  }
  // A diagnostic client is never installed in runtime.transports and never
  // receives an intake listener. It cannot launch a turn or make a delivery.
  async observe(c) {
    const r = this.runtime;
    if (r.closed || r.config.mode !== "live") throw Error("ISOLATED_MODE");
    if (c.gateway !== "milky") throw Error("QQ_GATEWAY_MISMATCH");
    if (
      this.observing.has(c.id) ||
      r.connecting.has(c.id) ||
      r.reconfiguringConnections.has(c.id)
    )
      throw Error("QQ_GATEWAY_BUSY");
    const transport = r.transportFactory(c);
    this.observing.add(c.id);
    let fault = null;
    transport.on("fault", (code) => {
      fault = knownErrorCodes.has(code) ? code : "CONNECTION_FAILED";
    });
    try {
      await transport.connect();
      if (fault || !transport.connected)
        throw Error(fault || "CONNECTION_FAILED");
      return {
        observationOnly: true,
        ...transport.gatewayInfo,
        eventChannel: true,
        lastEventAt: transport.lastEventAt ?? null,
      };
    } finally {
      this.observing.delete(c.id);
      transport.close();
    }
  }
  async replace(change, next, revision, drain) {
    const r = this.runtime;
    const { from, to, agents } = change;
    const id = from.id;
    if (this.observing.has(id) || r.connecting.has(id))
      throw Error("QQ_GATEWAY_BUSY");
    if (r.lifecycle?.owned.has(id))
      throw Error("STOP_MANAGED_QQ_PROCESSES_BEFORE_CONFIG_EDIT");
    const roles = new Set(agents.map((a) => a.id));
    const before = r.config;
    r.configChanging = true;
    r.reconfiguringConnections = new Set([id]);
    let settle;
    r.configSettled = new Promise((resolve) => {
      settle = resolve;
    });
    try {
      await drain(
        r,
        (ctx) => roles.has(ctx.agentId) && qq(ctx.conversation),
        () =>
          (this.receiving.get(id)?.size ?? 0) +
          [...r.transcripts.jobs.values()].filter((j) => roles.has(j.agentId))
            .length,
      );
      r.configDrain.controller.signal.throwIfAborted();
      if (r.closed) throw Error("RUNTIME_CLOSING");
      if (
        r.configStore.revision !== revision ||
        this.receiving.has(id) ||
        r.sendChains.has(id)
      )
        throw Error("CONFIG_CONFLICT");
      const plan = gatewayPreview(r.memory.db, before, next);
      if (plan.scopes.some((row) => row.needsConfirmation))
        throw Error("QQ_BASELINE_REQUIRED");
      if (plan.scopes.some((row) => row.inFlight))
        throw Error("QQ_GATEWAY_BUSY");
      // No asynchronous gap between final validation, saving and disarming.
      const previous = this.state(id);
      this.hold(to);
      let saved;
      try {
        saved = r.configStore.save(next, revision);
      } catch (cause) {
        if (previous)
          r.memory.db
            .prepare(
              `INSERT OR REPLACE INTO qq_gateway_routes
          (connection_id,account_id,gateway,namespace,phase,previous_seq,switched_at,activated_at)
          VALUES(?,?,?,?,?,?,?,?)`,
            )
            .run(
              previous.connection_id,
              previous.account_id,
              previous.gateway,
              previous.namespace,
              previous.phase,
              previous.previous_seq,
              previous.switched_at,
              previous.activated_at,
            );
        else
          r.memory.db
            .prepare("DELETE FROM qq_gateway_routes WHERE connection_id=?")
            .run(id);
        throw cause;
      }
      retainFunctionalConfigVersion(before, saved);
      r.connectionRecovery.disarm(id);
      const old = r.transports.get(id);
      r.transports.delete(id);
      old?.close();
      this.holdWakes(id, plan.scopes, from.messageIdNamespace);
      for (const role of roles) r.memory.due.rebuild(role);
      return {
        saved: true,
        affectedAgents: [...roles],
        reconnectRequired: true,
        reconnectConnections: to.enabled ? [id] : [],
        restartRequired: false,
        revokedGroupScopes: 0,
        manualConnectRequired: true,
      };
    } finally {
      r.configDrain = null;
      r.reconfiguringConnections = new Set();
      r.configChanging = false;
      settle();
    }
  }
}
