// Only explicit startup requests and established channels may retry.
// Recovery never replays sends or backfills missed messages.
import { knownErrorCodes } from "./error-codes.mjs";
import { QQLoginMonitor } from "./qq-login.mjs";
import { OutageNotice } from "./outage-notice.mjs";

const LOST = new Set([
  "CONNECTION_LOST",
  "MILKY_WS_ERROR",
  "MILKY_HEARTBEAT_TIMEOUT",
  "ONEBOT_WS_ERROR",
  "ONEBOT_HEARTBEAT_TIMEOUT",
  // QQ logged out behind a live gateway. Retrying only checks get_status, so it
  // reconnects once someone has logged QQ in again and never provokes risk control.
  "QQ_OFFLINE",
]);
// Identity and configuration failures will not heal by retrying.
const FATAL = new Set([
  "QQ_ACCOUNT_MISMATCH",
  "QQ_TAKEOVER_REQUIRED",
  "MILKY_TOKEN_ENV_MISSING",
  "MILKY_AUTH_FAILED",
  "MILKY_VERSION_UNSUPPORTED",
  "ONEBOT_TOKEN_ENV_MISSING",
  "CONNECTION_DISABLED",
  "UNKNOWN_CONNECTION",
  "ISOLATED_MODE",
]);
export class ConnectionRecovery {
  constructor(runtime) {
    this.runtime = runtime;
    this.states = new Map();
    this.login = new QQLoginMonitor(runtime);
    this.outage = new OutageNotice(runtime);
  }
  // A slow or unreachable optional channel cannot hold the global pause.
  // Register before connecting so a manual disconnect invalidates late failures.
  start(id) {
    const r = this.runtime;
    if (r.closed) throw Error("RUNTIME_CLOSING");
    if (r.config.mode !== "live") throw Error("ISOLATED_MODE");
    if (!r.connection(id).enabled) throw Error("CONNECTION_DISABLED");
    if (r.connecting.has(id) || r.transports.get(id)?.connected) return;
    if (r.gatewayRoutes?.manual(id)) {
      this.states.set(id, {
        state: "stopped",
        attempts: 0,
        error: "QQ_TAKEOVER_REQUIRED",
      });
      return;
    }
    const state = { state: "reconnecting", attempts: 0, initial: true };
    this.states.set(id, state);
    r.trackJob(this.attempt(id, state), "connection:" + id);
  }
  armed(id) {
    const previous = this.states.get(id);
    const current = {
      state: "connected",
      attempts: 0,
      nextRetryAt: null,
      error: null,
      attemptError: null,
      lostAt: null,
      lastGap: previous?.lostAt
        ? { lostAt: previous.lostAt, recoveredAt: this.runtime.now() }
        : previous?.lastGap || null,
    };
    this.states.set(id, current);
    if (!previous?.lostAt) return;
    // "Recovered" only goes to owners an outage line actually reached. A line
    // still on its way is waited for; if QQ dropped again meanwhile, the
    // recovery is stale and says nothing.
    const recover = () => {
      if (
        previous.told?.size &&
        this.states.get(id) === current &&
        current.state === "connected"
      )
        this.notify(id, "recovered", previous.noticeCode, null, [
          ...previous.told,
        ]);
    };
    if (!previous.sending?.size) recover();
    else
      this.runtime.trackJob(
        Promise.allSettled([...previous.sending]).then(recover),
        "connection:" + id,
      );
  }
  // At most one line per event and outage; the notice applies its own cooldown.
  notify(id, event, code, s = null, owners = null) {
    // Initial startup has no lost session and must not send an outage notice.
    if (s?.initial || s?.notified.has(event)) return;
    s?.notified.add(event);
    const job = this.outage.send(id, event, code, owners).then((delivered) => {
      if (!s || !delivered.length) return;
      for (const owner of delivered) s.told.add(owner);
      s.noticeCode = code;
    });
    if (s) {
      s.sending.add(job);
      const done = () => s.sending.delete(job);
      job.then(done, done);
    }
    this.runtime.trackJob(job, "connection:" + id);
  }
  disarm(id) {
    this.login.states.delete(id);
    this.states.delete(id);
    this.runtime.connectionFaults.delete(id);
  }
  lost(id, code) {
    const s = this.states.get(id);
    if (!s || s.state !== "connected") return;
    // Milky get_login_info can still return a cached uin after logout.
    // Require an operator to confirm login before arming this route again.
    const offline =
      code === "QQ_OFFLINE" && this.runtime.connection(id).gateway === "milky";
    if (
      offline ||
      (FATAL.has(code) && this.runtime.connection(id).gateway === "milky")
    ) {
      Object.assign(s, {
        state: "stopped",
        error: code,
        lostAt: this.runtime.now(),
        nextRetryAt: null,
        notified: new Set(),
        told: new Set(),
        sending: new Set(),
      });
      if (offline) this.notify(id, "offline", code, s);
      return;
    }
    if (!LOST.has(code)) return;
    Object.assign(s, {
      state: "retrying",
      attempts: 0,
      error: code,
      lostAt: this.runtime.now(),
      nextRetryAt: this.runtime.now() + this.delay(id, 1),
      notified: new Set(),
      told: new Set(),
      sending: new Set(),
      noticeCode: null,
    });
    if (code === "QQ_OFFLINE") this.notify(id, "offline", code, s);
  }
  policy(id) {
    return this.runtime.config.connections.find((c) => c.id === id)?.recovery;
  }
  // Exponential backoff with ±20% jitter so several connections do not retry in step.
  delay(id, attempt) {
    const p = this.policy(id) || { initialDelayMs: 2000, maxDelayMs: 300000 };
    const base = Math.min(
      p.maxDelayMs,
      p.initialDelayMs * 2 ** Math.max(0, attempt - 1),
    );
    return Math.round(base * (0.8 + 0.4 * this.runtime.random()));
  }
  tick() {
    const r = this.runtime;
    if (r.closed || r.configChanging || r.config.mode !== "live") return;
    const wake = this.login.tick();
    for (const [id, s] of this.states) {
      // Brief background wakes can exhaust a socket retry budget while the
      // network is still asleep. Never rearm a disarmed or held account.
      if (
        wake &&
        s.state === "exhausted" &&
        !FATAL.has(s.error) &&
        !FATAL.has(s.attemptError)
      ) {
        const c = r.config.connections.find((c) => c.id === id);
        if (
          c?.satori &&
          c.enabled &&
          c.recovery.autoReconnect &&
          !r.gatewayRoutes.manual(id)
        ) {
          Object.assign(s, {
            state: "retrying",
            attempts: 0,
            nextRetryAt: r.now() + 5000,
          });
        }
      }
      if (s.state !== "retrying" || r.now() < s.nextRetryAt) continue;
      const c = r.config.connections.find((c) => c.id === id);
      // A manual instance restart also requests its socket back, even if
      // regular automatic reconnection is off. Disarm still removes the state.
      if (
        !c?.enabled ||
        (!c.recovery.autoReconnect && !(s.manualRestartUntil > r.now()))
      ) {
        Object.assign(s, { state: "stopped", nextRetryAt: null });
        continue;
      }
      if (r.connecting.has(id) || r.reconfiguringConnections.has(id)) continue;
      s.attempts++;
      Object.assign(s, { state: "reconnecting", nextRetryAt: null });
      r.trackJob(this.attempt(id, s), "connection:" + id);
    }
  }
  async attempt(id, s) {
    const r = this.runtime;
    try {
      await r.connectConnection(id, { automatic: true });
    } catch (error) {
      if (this.states.get(id) !== s) return;
      if (error?.message === "CONNECTION_ALREADY_STARTED")
        return this.armed(id);
      // Why the latest attempt failed (e.g. QQ still not logged in), as a
      // reviewed code only; the lost reason stays in `error`.
      s.attemptError = knownErrorCodes.has(error?.message)
        ? error.message
        : "CONNECTION_FAILED";
      const policy = this.policy(id);
      if (s.initial) {
        s.error = s.attemptError;
        if (!r.closed) r.connectionFaults.set(id, s.error);
        if (
          !policy?.autoReconnect ||
          FATAL.has(s.error) ||
          r.gatewayRoutes?.manual(id)
        ) {
          Object.assign(s, { state: "stopped", nextRetryAt: null });
          return;
        }
      }
      const max = policy?.maxAttempts ?? 0;
      if (FATAL.has(error?.message) || s.attempts >= max) {
        Object.assign(s, {
          state: "exhausted",
          error: FATAL.has(error?.message) ? error.message : s.error,
          nextRetryAt: null,
        });
        if (!r.closed) {
          r.connectionFaults.set(id, "QQ_AUTO_RECONNECT_EXHAUSTED");
          this.notify(
            id,
            "exhausted",
            FATAL.has(error?.message)
              ? error.message
              : "QQ_AUTO_RECONNECT_EXHAUSTED",
            s,
          );
        }
        return;
      }
      Object.assign(s, {
        state: "retrying",
        nextRetryAt: r.now() + this.delay(id, s.attempts + 1),
      });
      // Dropped for another reason, but QQ turned out to be logged out.
      if (s.attemptError === "QQ_OFFLINE")
        this.notify(id, "offline", "QQ_OFFLINE", s);
    }
  }
  snapshot(id) {
    const s = this.states.get(id),
      p = this.policy(id);
    return {
      enabled: p?.autoReconnect === true,
      maxAttempts: p?.maxAttempts ?? 0,
      state: s?.state || "idle",
      attempts: s?.attempts || 0,
      nextRetryAt: s?.nextRetryAt ?? null,
      error: s?.error ?? null,
      attemptError: s?.attemptError ?? null,
      lostAt: s?.lostAt ?? null,
      lastGap: s?.lastGap ?? null,
    };
  }
}
