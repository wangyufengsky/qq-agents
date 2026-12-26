// @ts-check
import { setTimeout as sleep } from "node:timers/promises";
import { knownErrorCodes } from "./error-codes.mjs";

// Explicit resume checks each active role's backend. QQ recovery runs
// independently and cannot delay the first local turn.
// An administrator's own pause or resume request ends the automatic attempt.
export class AutoResume {
  /**
   * @param {any} runtime
   * @param {{enabled?: boolean, maxAttempts?: number, initialDelayMs?: number, maxDelayMs?: number, wait?: (ms: number, signal: AbortSignal) => Promise<unknown>}} [options]
   */
  constructor(
    runtime,
    {
      enabled = false,
      maxAttempts = 10,
      initialDelayMs = 5000,
      maxDelayMs = 60000,
      wait = (ms, signal) => sleep(ms, undefined, { signal, ref: false }),
    } = {},
  ) {
    this.runtime = runtime;
    this.enabled = enabled;
    this.maxAttempts = maxAttempts;
    this.initialDelayMs = initialDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.wait = wait;
    this.controller = new AbortController();
    /** @type {{state: string, attempts: number, error: string | null, nextAttemptAt: number | null, resumedAt: number | null}} */
    this.status = {
      state: enabled ? "waiting" : "off",
      attempts: 0,
      error: null,
      nextAttemptAt: null,
      resumedAt: null,
    };
  }
  snapshot() {
    return { enabled: this.enabled, ...this.status };
  }
  /** The administrator took over (pause, resume or isolated mode). */
  cancel(state = "cancelled") {
    if (!["waiting", "resuming"].includes(this.status.state)) return;
    Object.assign(this.status, { state, nextAttemptAt: null });
    this.controller.abort();
  }
  async run() {
    if (!this.enabled) return this.snapshot();
    const r = this.runtime,
      signal = this.controller.signal;
    while (!signal.aborted && !r.closed) {
      if (r.config.mode !== "live")
        return this.finish("skipped", "ISOLATED_MODE");
      if (!r.config.globalPaused) return this.finish("not-needed");
      this.status.attempts++;
      Object.assign(this.status, { state: "resuming", nextAttemptAt: null });
      try {
        await this.attempt();
        if (signal.aborted || r.closed) break;
        await r.pause("all", false);
        this.status.resumedAt = r.now();
        return this.finish("resumed");
      } catch (error) {
        if (signal.aborted || r.closed) break;
        this.status.error =
          error instanceof Error && knownErrorCodes.has(error.message)
            ? error.message
            : "AUTO_RESUME_FAILED";
        if (this.status.attempts >= this.maxAttempts)
          return this.finish("failed", this.status.error);
      }
      const delay = Math.min(
        this.maxDelayMs,
        this.initialDelayMs * 2 ** (this.status.attempts - 1),
      );
      Object.assign(this.status, {
        state: "waiting",
        nextAttemptAt: r.now() + delay,
      });
      await this.wait(delay, signal).catch(() => {});
    }
    return this.snapshot();
  }
  async attempt() {
    const r = this.runtime;
    if (this.status.attempts === 1)
      for (const connection of r.config.connections)
        if (connection.enabled) r.connectionRecovery.start(connection.id);
    // Probe each unpaused agent's own backend: a backend check covers every
    // agent on it, so a deliberately paused role could hold the others back.
    for (const a of r.config.agents.filter(
      (/** @type {any} */ a) => !a.paused,
    )) {
      const backend = r.backendConnections.adapter(a);
      const health = backend.health
        ? await backend.health()
        : { models: await backend.models() };
      if (!Array.isArray(health?.models)) throw Error("BACKEND_PROBE_FAILED");
    }
  }
  /** @param {string} state @param {string | null} [error] */
  finish(state, error = null) {
    Object.assign(this.status, { state, error, nextAttemptAt: null });
    return this.snapshot();
  }
}
