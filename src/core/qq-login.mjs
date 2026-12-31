// @ts-check
import { knownErrorCodes } from "./error-codes.mjs";
import { LLBotManager } from "../transport/llbot-manager.mjs";

// A Milky pong proves only the local socket. Keep the optional QQ login
// observation independent, including when a different socket replaces it.
const INTERVAL = 30000;
const CONFIRM = 15000;
export class QQLoginMonitor {
  /** @param {any} runtime */
  constructor(runtime) {
    this.runtime = runtime;
    this.manager = new LLBotManager(runtime.installationRoot);
    this.states = new Map();
    this.lastTick = runtime.now();
  }
  /** @param {any} c */
  snapshot(c) {
    if (!c.satori) return;
    const r = this.runtime,
      t = r.transports.get(c.id),
      login = t?.satori?.loginState;
    const checkedAt = login?.checkedAt ?? null;
    const s = this.states.get(c.id);
    const age = r.now() - (checkedAt ?? 0);
    return {
      online:
        t?.connected && checkedAt !== null && age >= -1000 && age < INTERVAL * 2
          ? (login?.online ?? null)
          : null,
      checkedAt,
      managed: !!this.manager.bound(c),
      busy: !!s?.busy,
      error: s?.error ?? null,
      restartedAt: s?.restartedAt ?? null,
    };
  }
  tick() {
    const r = this.runtime,
      now = r.now();
    const wake = now - this.lastTick > INTERVAL || now < this.lastTick;
    this.lastTick = now;
    for (const c of r.config.connections) {
      const channel = r.transports.get(c.id);
      if (
        !c.enabled ||
        !c.satori ||
        !channel?.connected ||
        !channel.satori?.checkLogin
      )
        continue;
      const s = this.states.get(c.id);
      if (wake && s) {
        // A background wake with no working network must not consume a restart.
        s.offlineSince = null;
        s.next = now;
      }
      if (
        s?.busy ||
        now < (s?.next ?? 0) ||
        r.connecting.has(c.id) ||
        r.reconfiguringConnections.has(c.id) ||
        r.gatewayRoutes.manual(c.id)
      )
        continue;
      r.trackJob(this.run(c.id, "auto"), "connection:" + c.id);
    }
    return wake;
  }
  /** @param {string} id @param {"check"|"reconnect"|"auto"} action */
  async run(id, action) {
    const r = this.runtime,
      c = r.connection(id),
      t = r.transports.get(id),
      client = t?.satori;
    const auto = action === "auto";
    if (
      r.closed ||
      r.maintenance.active ||
      r.configChanging ||
      r.reconfiguringConnections.has(id)
    )
      throw Error("CONFIG_CONFLICT");
    if (r.config.mode !== "live") throw Error("ISOLATED_MODE");
    if (!c.enabled) throw Error("CONNECTION_DISABLED");
    if (c.gateway !== "milky" || !c.satori) throw Error("INVALID_ACTION");
    if (r.gatewayRoutes.manual(id)) throw Error("QQ_TAKEOVER_REQUIRED");
    if (!t?.connected || !client?.checkLogin) throw Error("QQ_NOT_CONNECTED");
    const s = this.states.get(id) ?? { offlineSince: null, restartedAt: null };
    if (s.busy || r.connecting.has(id)) throw Error("CONNECTION_IN_PROGRESS");
    this.states.set(id, s);
    const current = () =>
      !r.closed &&
      !r.maintenance.active &&
      !r.configChanging &&
      r.config.mode === "live" &&
      this.states.get(id) === s &&
      r.connection(id) === c &&
      r.transports.get(id) === t &&
      t.connected &&
      t.satori === client &&
      !r.reconfiguringConnections.has(id) &&
      !r.gatewayRoutes.manual(id);
    s.busy = true;
    s.next = r.now() + INTERVAL;
    try {
      await client.checkLogin();
      if (!current()) return { cancelled: true };
      const online = client.loginState.online;
      if (online === true) {
        s.error = null;
        s.restartedAt = null;
      }
      if (online !== false) s.offlineSince = null;
      if (action === "check") return { online };
      if (online === false) {
        if (!this.manager.bound(c)) return { online: false, restarted: false };
        if (auto) {
          if (
            !c.recovery.autoReconnect ||
            s.restartedAt !== null ||
            s.error === "QQ_ACCOUNT_MISMATCH" ||
            s.error === "LLBOT_MANAGER_DENIED"
          )
            return;
          if (s.offlineSince === null) {
            s.offlineSince = r.now();
            s.next = r.now() + CONFIRM;
            return;
          }
          if (r.now() - s.offlineSince < CONFIRM) return;
        }
        // Revalidate the specific instance through the manager immediately before
        // restarting. Leave the WS retry to ordinary recovery when its socket drops.
        s.error = null;
        const restarted = await this.manager.restart(
          c,
          () => current() && client.loginState.online === false,
          () => {
            // The manager can accept the POST even if the reply never arrives.
            s.restartedAt = r.now();
            if (!auto) {
              const route = r.connectionRecovery.states.get(id);
              if (route) route.manualRestartUntil = r.now() + 60000;
            }
          },
        );
        if (this.states.get(id) !== s) return { cancelled: true };
        if (restarted) {
          s.restartedAt = r.now();
          s.next = r.now() + CONFIRM;
        }
        return { online: false, restarted };
      }
      if (!auto) {
        s.error = null;
        // A healthy login or an inconclusive probe only permits a socket refresh.
        // Do not revoke the agent's unrelated work or override a takeover hold.
        t.close();
        r.connectionRecovery.lost(id, "CONNECTION_LOST");
        await r.connectConnection(id, { automatic: true });
        return { reconnected: true };
      }
    } catch (e) {
      if (this.states.get(id) === s)
        s.error =
          e instanceof Error && knownErrorCodes.has(e.message)
            ? e.message
            : "CONNECTION_FAILED";
      if (!auto) throw e;
    } finally {
      s.busy = false;
    }
  }
}
