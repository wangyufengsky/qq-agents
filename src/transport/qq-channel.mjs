import { EventEmitter } from "node:events";
import WebSocket from "ws";

// A half-open TCP connection (NAT timeout, host sleep, a frozen gateway) never
// fires "close". Ping the gateway and treat a socket that has sent nothing,
// not even a pong, for this long as lost so connection recovery takes over.
export const HEARTBEAT_TIMEOUT_MS = 90000;

export class QQChannel extends EventEmitter {
  constructor(config, { fetchImpl = fetch, WebSocketImpl = WebSocket } = {}) {
    super();
    this.config = config;
    this.protocol = config.gateway === "milky" ? "MILKY" : "ONEBOT";
    this.fetch = fetchImpl;
    this.WS = WebSocketImpl;
    this.connected = false;
    this.closed = true;
    this.epoch = 0;
    this.lastEventAt = null;
    this.lastFrameAt = null;
  }
  heartbeatTimeoutMs() {
    return this.config.recovery?.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  }
  headers() {
    const value = this.config.tokenEnv ? process.env[this.config.tokenEnv] : "";
    if (this.config.tokenEnv && !value)
      throw Error(this.protocol + "_TOKEN_ENV_MISSING");
    return {
      "content-type": "application/json",
      ...(value ? { authorization: `Bearer ${value}` } : {}),
    };
  }
  eventUrl() {
    return this.config.wsUrl;
  }
  async connect() {
    this.close();
    const epoch = ++this.epoch;
    this.closed = false;
    const s = await this.status();
    if (s.online === false) throw Error("QQ_OFFLINE");
    if (this.closed || epoch !== this.epoch)
      throw Error("CONNECTION_CANCELLED");
    await new Promise((resolve, reject) => {
      const socket = new this.WS(this.eventUrl(), {
        headers: this.headers(),
        maxPayload: 2 * 1024 * 1024,
        handshakeTimeout: 5000,
      });
      this.socket = socket;
      let settled = false,
        watchdog,
        handshake;
      const current = () =>
        !this.closed && epoch === this.epoch && this.socket === socket;
      const stopWatchdog = () => {
        clearInterval(watchdog);
        clearTimeout(handshake);
      };
      // Take the socket down ourselves; its later "close" is no longer current
      // and must not report a second fault.
      const drop = (code) => {
        settle(Error(code));
        stopWatchdog();
        this.connected = false;
        this.socket = null;
        this.emit("fault", code);
        this.emit("status");
        if (typeof socket.terminate === "function") socket.terminate();
        else socket.close();
      };
      this.stopWatchdog = stopWatchdog;
      const startWatchdog = () => {
        const timeout = this.heartbeatTimeoutMs();
        if (!timeout) return;
        this.lastFrameAt = Date.now();
        watchdog = setInterval(
          () => {
            if (!current()) return stopWatchdog();
            if (Date.now() - this.lastFrameAt < timeout) {
              if (typeof socket.ping === "function")
                try {
                  socket.ping();
                } catch {
                  // A failing ping surfaces as an "error" or "close" event.
                }
              return;
            }
            drop(this.protocol + "_HEARTBEAT_TIMEOUT");
          },
          Math.max(1000, Math.floor(timeout / 3)),
        );
        watchdog.unref?.();
      };
      const settle = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshake);
        if (this.cancelConnect === cancel) this.cancelConnect = null;
        if (error) reject(error);
        else resolve();
      };
      const cancel = () => settle(Error("CONNECTION_CANCELLED"));
      this.cancelConnect = cancel;
      const ready = () => {
        if (!current() || settled) return;
        this.connected = true;
        startWatchdog();
        this.emit("status");
        settle();
      };
      socket.once("open", () => {
        if (!current()) {
          cancel();
          return;
        }
        // LLBot can accept the upgrade then close with 1008 on bad auth.
        // A pong or authenticated event proves the socket stayed open.
        if (this.protocol === "MILKY" && typeof socket.ping === "function") {
          handshake = setTimeout(() => {
            if (current() && !settled) drop("MILKY_WS_ERROR");
          }, 5000);
          socket.ping();
        } else ready();
      });
      socket.on("pong", () => {
        if (current()) {
          this.lastFrameAt = Date.now();
          ready();
        }
      });
      socket.on("unexpected-response", (_req, response) => {
        response.resume();
        if (!current()) return;
        const code =
          this.protocol === "MILKY" && [401, 403].includes(response.statusCode)
            ? "MILKY_AUTH_FAILED"
            : this.protocol + "_WS_ERROR";
        settle(Error(code));
        drop(code);
      });
      socket.on("error", () => {
        if (!current()) return;
        const opened = this.connected;
        stopWatchdog();
        this.connected = false;
        settle(Error(this.protocol + "_WS_ERROR"));
        if (opened) this.emit("fault", this.protocol + "_WS_ERROR");
        this.emit("status");
        socket.close();
      });
      socket.on("message", (data) => {
        if (!current()) return;
        this.lastFrameAt = Date.now();
        let raw;
        try {
          raw = JSON.parse(data.toString());
        } catch {
          raw = null;
        }
        // One unreadable frame is dropped and reported; the receive channel stays up.
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          this.emit("fault", "INVALID_" + this.protocol + "_EVENT");
          return;
        }
        // Another QQ account on this gateway is an identity failure: stop for good.
        if (this.protocol === "MILKY" && !Number.isSafeInteger(raw.self_id)) {
          this.emit("fault", "INVALID_MILKY_EVENT");
          return;
        }
        if (String(raw.self_id) !== this.config.accountId) {
          settle(Error("QQ_ACCOUNT_MISMATCH"));
          this.emit("fault", "QQ_ACCOUNT_MISMATCH");
          this.close();
          return;
        }
        // A reachable gateway is not evidence that its QQ session survived.
        if (this.reportsOffline(raw)) {
          drop("QQ_OFFLINE");
          return;
        }
        ready();
        this.lastEventAt = Date.now();
        this.emit("event", raw);
      });
      socket.on("close", (code) => {
        // A socket replaced by close()/connect() must not mark the newer connection as down.
        if (!current()) return;
        stopWatchdog();
        settle(
          Error(
            code === 1008 && this.protocol === "MILKY"
              ? "MILKY_AUTH_FAILED"
              : "CONNECTION_CANCELLED",
          ),
        );
        const wasConnected = this.connected;
        this.connected = false;
        this.socket = null;
        if (wasConnected)
          this.emit(
            "fault",
            code === 1008 && this.protocol === "MILKY"
              ? "MILKY_AUTH_FAILED"
              : "CONNECTION_LOST",
          );
        this.emit("status");
      });
    });
  }
  close() {
    this.closed = true;
    this.epoch++;
    this.cancelConnect?.();
    this.connected = false;
    this.stopWatchdog?.();
    this.socket?.close();
    this.socket = null;
  }
}
