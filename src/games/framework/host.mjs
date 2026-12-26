// @ts-check
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { gameDatabase } from "./database.mjs";
import { gameModuleVersion } from "./module.mjs";
import { GameWorker } from "./worker.mjs";
import { fetchQqAvatar } from "./avatar.mjs";
import { buildChildEnv } from "../../core/child-env.mjs";
import { canonical, digest, fail } from "../core/value.mjs";

/** Page-facing opponent name: explicit game name, else the agent name; never the QQ account.
 * @param {any} agent */
export function gameName(agent) {
  const name = (agent.games?.publicName || agent.name || "")
    // eslint-disable-next-line no-control-regex -- deliberately strips control characters
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  return Array.from(name || "AI 对手")
    .slice(0, 24)
    .join("");
}

/** The only bridge between authenticated QQ intake and the game database. */
export class GameHost {
  /** @param {any} runtime @param {{database?:string,launch?:boolean,fetchAvatar?:typeof fetchQqAvatar}} [options] */
  constructor(
    runtime,
    { database, launch = true, fetchAvatar = fetchQqAvatar } = {},
  ) {
    this.fetchAvatar = fetchAvatar;
    /** @type {Map<string,{type:string,body:Buffer,at:number}|null>} */
    this.avatars = new Map();
    this.avatarRefresh = false;
    /** @type {Map<string,number>} */
    this.avatarFailures = new Map();
    this.runtime = runtime;
    this.launch = launch;
    this.database = database;
    this.ready = false;
    this.closed = false;
    this.pumping = false;
    /** @type {any} */ this.childFailure = null;
    /** @type {any} */ this.child = null;
    /** @type {any} */ this.kernel = null;
    /** @type {any} */ this.identity = null;
    /** @type {any} */ this.jobs = null;
    this.worker = new GameWorker(this);
  }
  get policy() {
    return this.runtime.config.games;
  }
  ensure() {
    if (!this.policy.enabled || this.closed) fail("GAMES_DISABLED", 403);
    if (this.kernel) return;
    const database =
      this.database ||
      path.join(this.runtime.installationRoot, "games", "rooms.sqlite");
    mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
    const p = this.policy;
    Object.assign(
      this,
      gameDatabase({
        database,
        clock: () => this.runtime.now(),
        maxRooms: p.maxRooms,
        maxHistoryRooms: p.maxHistoryRooms,
        gate: (job) => this.gate(job),
        limits: {
          roomAttempts: p.maxAttemptsPerRoom,
          agentAttempts: p.maxAttemptsPerAgent,
          totalAttempts: p.maxAttemptsTotal,
          attemptTokens: p.reservedTokensPerAttempt,
          roomTokens: p.maxTokensPerRoom,
          agentTokens: p.maxTokensPerAgent,
          totalTokens: p.maxTokensTotal,
        },
      }),
    );
    this.jobs.recover();
    this.refreshAccess();
    this.settings = canonical(p);
    if (!this.launch) {
      this.ready = true;
      return;
    }
    this.child = fork(
      new URL("./service.mjs", import.meta.url),
      [database, String(p.port), p.publicOrigin],
      {
        env: buildChildEnv("game-service"),
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        execArgv: [],
      },
    );
    this.child.on("message", (/** @type {any} */ message) => {
      if (message?.ready === true) {
        this.ready = true;
        // A restarted child starts empty; resend the cache and refresh stale entries.
        for (const agentId of this.avatars.keys()) this.pushAvatar(agentId);
        this.refreshAvatars();
      }
      if (
        typeof message?.retry === "string" &&
        typeof message.roomId === "string"
      ) {
        this.runtime.trackJob(
          this.retryOwner(message.roomId, message.principalId)
            .then((result) => {
              if (this.child.connected)
                this.child.send({ retry: message.retry, result });
            })
            .catch((/** @type {unknown} */ error) => {
              const code =
                error instanceof Error &&
                [
                  "GAME_RETRY_LIMIT",
                  "GAME_OUTCOME_UNKNOWN",
                  "GAME_BUDGET_EXHAUSTED",
                  "GAME_BACKEND_BUSY",
                  "GAME_JOB_NOT_RUNNABLE",
                ].includes(error.message)
                  ? error.message
                  : "GAME_RETRY_UNAVAILABLE";
              if (this.child.connected)
                this.child.send({ retry: message.retry, error: code });
            }),
          "games",
        );
      }
      if (message?.admission && typeof message.roomId === "string") {
        let allowed = false;
        try {
          allowed = this.admit(message.roomId);
        } catch {
          /* Unknown rooms fail closed. */
        }
        if (this.child.connected)
          this.child.send({ admission: message.admission, allowed });
      }
    });
    this.child.on("error", () => {
      this.childFailure = { code: "GAME_SERVICE_START_FAILED" };
      this.runtime.diagnostics.report(Error("GAME_SERVICE_START_FAILED"), {
        component: "games",
      });
      this.ready = false;
    });
    this.child.on(
      "exit",
      (/** @type {number|null} */ code, /** @type {string|null} */ signal) => {
        this.childFailure = {
          code: "GAME_SERVICE_EXITED",
          exitCode: code,
          signal,
        };
        this.ready = false;
        if (!this.closed)
          this.runtime.diagnostics.report(Error("GAME_SERVICE_EXITED"), {
            component: "games",
          });
      },
    );
  }
  /** Avatars are display-only: fetched outside any turn, cached, and served by the child under a hash path. */
  refreshAvatars() {
    if (this.avatarRefresh || !this.child || !this.ready) return;
    const now = this.runtime.now(),
      due = [];
    for (const a of this.runtime.config.agents) {
      const wanted =
        this.runtime.config.mode === "live" &&
        a.games?.enabled &&
        a.connectionId &&
        a.games.avatar === "qq";
      const cached = this.avatars.get(a.id);
      if (!wanted) {
        if (cached !== undefined) {
          this.avatars.delete(a.id);
          this.pushAvatar(a.id);
        }
        continue;
      }
      // Failures retry hourly; successes refresh daily.
      if (
        cached === undefined ||
        (now - (cached?.at ?? 0) >= 86400000 &&
          now - (this.avatarFailures.get(a.id) ?? 0) >= 3600000)
      )
        due.push(a);
    }
    if (!due.length) return;
    this.avatarRefresh = true;
    this.runtime.trackJob(
      (async () => {
        for (const a of due) {
          const avatar = await this.fetchAvatar(
            String(this.runtime.connection(a.connectionId).accountId),
          );
          if (avatar) {
            this.avatars.set(a.id, { ...avatar, at: this.runtime.now() });
            this.avatarFailures.delete(a.id);
          } else {
            if (!this.avatars.get(a.id)) this.avatars.set(a.id, null);
            this.avatarFailures.set(a.id, this.runtime.now());
          }
          this.pushAvatar(a.id);
        }
      })().finally(() => {
        this.avatarRefresh = false;
      }),
      "games",
    );
  }
  /** @param {string} agentId */
  pushAvatar(agentId) {
    const avatar = this.avatars.get(agentId);
    if (this.child?.connected)
      this.child.send({
        avatar: avatar
          ? { agentId, type: avatar.type, body: avatar.body.toString("base64") }
          : { agentId, remove: true },
      });
  }
  /** @param {string} roomId @returns {any} */
  source(roomId) {
    const row = this.kernel.store.db
      .prepare("SELECT data FROM game_host_rooms WHERE id=?")
      .get(roomId);
    if (!row) fail("ROOM_UNAVAILABLE", 404);
    return JSON.parse(row.data);
  }
  /** @param {any} source @param {any} [ctx] */
  permission(source, ctx) {
    const r = this.runtime,
      a = r.config.agents.find(
        (/** @type {any} */ a) => a.id === source.agentId,
      );
    if (
      !this.policy.enabled ||
      !a?.games.enabled ||
      !a.connectionId ||
      a.connectionId !== source.connectionId ||
      (source.accountId &&
        this.runtime.connection(a.connectionId).accountId !==
          source.accountId) ||
      (source.backendId && a.backendId !== source.backendId)
    )
      return "GAMES_DISABLED";
    return r.blockers(a, source.conversation, ctx)[0] || null;
  }
  /** @param {any} job */
  gate(job) {
    const source = this.source(job.roomId),
      r = this.runtime,
      a = r.config.agents.find((/** @type {any} */ a) => a.id === job.agentId),
      ctx = this.worker.active.get(job.run?.runId);
    const permission = this.permission(source, ctx);
    if (permission) return permission;
    if (!this.ready || this.settings !== canonical(this.policy))
      return "GAME_SERVICE_UNAVAILABLE";
    if (!r.transports.get(a.connectionId)?.connected) return "QQ_NOT_CONNECTED";
    if (
      r.config.backends.find((/** @type {any} */ b) => b.id === a.backendId)
        ?.type !== "codex"
    )
      return "GAME_BACKEND_UNSUPPORTED";
    if (r.backendConnections.blocked.has(a.id)) return "BACKEND_UNAVAILABLE";
    for (const other of r.running.values())
      if (other !== ctx && other.backendId === a.backendId)
        return "GAME_BACKEND_BUSY";
    for (const row of this.kernel.store.db
      .prepare("SELECT data FROM game_jobs WHERE status='outcome_unknown'")
      .all()) {
      const other = JSON.parse(row.data);
      if (other.agentId === job.agentId || other.roomId === job.roomId)
        return "GAME_OUTCOME_UNKNOWN";
    }
    return null;
  }
  /** Public admission is read-only; periodic host ticks maintain the child's short authorization cache.
   * @param {string} roomId */
  admit(roomId) {
    const source = this.source(roomId);
    return (
      !this.permission(
        source,
        [...this.worker.active.values()].find(
          (ctx) =>
            ctx.agentId === source.agentId &&
            ctx.source === source.conversation,
        ),
      ) && this.settings === canonical(this.policy)
    );
  }
  /** @param {string} [roomId] */
  refreshAccess(roomId) {
    if (!this.kernel) return;
    this.kernel.store.transaction(() => {
      if (!roomId)
        this.kernel.store.db.exec(
          "DELETE FROM game_host_rooms WHERE id NOT IN (SELECT id FROM game_rooms)",
        );
      const rows = roomId
        ? this.kernel.store.db
            .prepare("SELECT id,data FROM game_host_rooms WHERE id=?")
            .all(roomId)
        : this.kernel.store.db
            .prepare("SELECT id,data FROM game_host_rooms")
            .all();
      for (const row of rows) {
        const source = JSON.parse(row.data);
        const access = !this.permission(
          source,
          [...this.worker.active.values()].find(
            (ctx) =>
              ctx.agentId === source.agentId &&
              ctx.source === source.conversation,
          ),
        );
        if (
          source.access === access &&
          source.accessUntil > this.runtime.now() + 1500
        )
          continue;
        source.access = access;
        source.accessUntil = this.runtime.now() + 3000;
        this.kernel.store.db
          .prepare("UPDATE game_host_rooms SET data=? WHERE id=?")
          .run(JSON.stringify(source), row.id);
      }
    });
  }

  status() {
    if (!this.kernel) return { enabled: this.policy.enabled, ready: false };
    const entry = this.kernel.store.db
      .prepare("SELECT data FROM game_entry WHERE id=1")
      .get();
    return {
      enabled: this.policy.enabled,
      ready: this.ready && this.settings === canonical(this.policy),
      origin:
        this.policy.publicOrigin || `http://127.0.0.1:${this.policy.port}`,
      externallyVerified: !!(
        this.ready &&
        this.settings === canonical(this.policy) &&
        entry &&
        JSON.parse(entry.data).publicOrigin === this.policy.publicOrigin &&
        JSON.parse(entry.data).verified
      ),
      budgets: this.jobs.budgetStatus(),
      roomBudgets: this.kernel.store.db
        .prepare("SELECT id FROM game_rooms")
        .all()
        .map((/** @type {any} */ row) => ({
          roomId: row.id,
          budget: this.jobs.budgetStatus(undefined, row.id).at(-1),
        })),
      agentBudgets: this.runtime.config.agents.map(
        (/** @type {any} */ agent) => ({
          agentId: agent.id,
          budgets: this.jobs.budgetStatus(agent.id),
        }),
      ),

      childFailure: this.childFailure,
      jobs: this.kernel.store.db
        .prepare(
          "SELECT id,room_id,status,data FROM game_jobs ORDER BY rowid DESC LIMIT 100",
        )
        .all()
        .map((/** @type {any} */ row) => ({
          decisionId: row.id,
          roomId: row.room_id,
          status: row.status,
          reason: JSON.parse(row.data).reason,
        })),
      counts: this.kernel.store.db
        .prepare(
          "SELECT status,count(*) AS count FROM game_jobs GROUP BY status",
        )
        .all(),
    };
  }
  /** @param {string} challenge @param {boolean} external */
  verifyEntry(challenge, external) {
    this.ensure();
    const row = this.kernel.store.db
        .prepare("SELECT data FROM game_entry WHERE id=1")
        .get(),
      entry = row && JSON.parse(row.data);
    if (
      !this.policy.publicOrigin ||
      !entry ||
      !external ||
      entry.challenge !== challenge ||
      entry.publicOrigin !== this.policy.publicOrigin
    )
      fail("EXTERNAL_VERIFICATION_REQUIRED", 403);
    entry.verified = true;
    this.kernel.store.db
      .prepare("UPDATE game_entry SET data=? WHERE id=1")
      .run(JSON.stringify(entry));
    return { verified: true };
  }
  /** @param {any} ctx @param {string} eventId @param {RegExp} [command] */
  authenticated(ctx, eventId, command = /^下五子棋[！!。]?$/) {
    const a = this.runtime.assertActive(ctx);
    const row = this.runtime.memory.db
      .prepare(
        "SELECT * FROM events WHERE id=? AND agent_id=? AND conversation=?",
      )
      .get(eventId, a.id, ctx.conversation);
    const payload = row && JSON.parse(row.payload);
    if (
      !row ||
      row.kind !== "message.received" ||
      row.direction === "out" ||
      !payload?.trustedInput ||
      !row.sender_id ||
      !(
        Array.isArray(payload.segments)
          ? payload.segments
              .filter((/** @type {any} */ s) => s.type === "text")
              .map((/** @type {any} */ s) => s.data.text || "")
              .join("")
              .trim()
          : row.body.trim()
      )
        .normalize("NFKC")
        .replace(/\s+/gu, " ")
        .trim()
        .match(command)
    )
      fail("GAME_REQUEST_REQUIRED", 403);
    if (this.runtime.now() - Number(row.observed_at) > 600000)
      fail("GAME_REQUEST_EXPIRED", 403);
    return {
      agentId: a.id,
      connectionId: a.connectionId,
      accountId: this.runtime.connection(a.connectionId).accountId,
      backendId: a.backendId,
      conversation: ctx.conversation,
      senderId: row.sender_id,
      group: ctx.conversation.startsWith("group:"),
    };
  }
  /** @param {any} ctx @param {any} args */
  async create(ctx, args) {
    this.ensure();
    const source = this.authenticated(ctx, args.eventId),
      reason = this.permission(source, ctx);
    if (reason) fail(reason, 403);
    if (args.gameType !== "gomoku" || Object.keys(args.options || {}).length)
      fail("GAME_NOT_AVAILABLE", 400);
    if (!this.status().ready) fail("GAME_SERVICE_UNAVAILABLE", 503);
    if (
      (this.launch && !this.policy.publicOrigin) ||
      (this.policy.publicOrigin && !this.status().externallyVerified)
    )
      fail("EXTERNAL_VERIFICATION_REQUIRED", 403);
    const a = this.runtime.agent(source.agentId);
    if (
      this.runtime.config.backends.find(
        (/** @type {any} */ b) => b.id === a.backendId,
      )?.type !== "codex"
    )
      fail("GAME_BACKEND_UNSUPPORTED", 403);
    const principal =
      "qq:" +
      digest(
        JSON.stringify([
          source.agentId,
          source.connectionId,
          source.conversation,
          source.senderId,
        ]),
      );
    const requestKey = digest(JSON.stringify([source, args.requestId]));
    const previous = this.kernel.store.db
      .prepare("SELECT data FROM game_host_requests WHERE id=?")
      .get(requestKey);
    if (previous) return JSON.parse(previous.data).result;
    const prepared = this.kernel.store.transaction(() => {
      this.requestCapacity();
      const existing = this.kernel.store.db
        .prepare(
          "SELECT r.id,h.data FROM game_rooms r JOIN game_host_rooms h ON h.id=r.id WHERE json_extract(r.data,'$.lifecycle') IN ('waiting','active','paused')",
        )
        .all()
        .find((/** @type {any} */ row) => {
          const previous = JSON.parse(row.data);
          return [
            "agentId",
            "connectionId",
            "accountId",
            "backendId",
            "conversation",
            "senderId",
            "group",
          ].every((key) => previous[key] === /** @type {any} */ (source)[key]);
        });
      if (existing)
        return this.prepareInvitation(
          existing.id,
          source,
          args.requestId,
          requestKey,
        );
      this.sourceCapacity(source);
      const owner = this.kernel.actor(principal),
        { roomId } = this.kernel.createRoom(owner, {
          requestId: args.requestId,
          gameType: "gomoku",
          moduleVersion: gameModuleVersion,
          options: {},
          participants: [
            { principalId: principal, kind: "human", label: "玩家" },
            {
              principalId: "agent:" + a.id,
              kind: "ai",
              agentId: a.id,
              label: gameName(a),
            },
          ],
        });
      this.kernel.store.db
        .prepare("INSERT OR IGNORE INTO game_host_rooms VALUES(?,?)")
        .run(
          roomId,
          JSON.stringify({
            ...source,
            access: true,
            accessUntil: this.runtime.now() + 3000,
          }),
        );
      this.identity.confirmAgent(
        roomId,
        this.kernel.actor("agent:" + a.id),
        a.id,
      );
      return this.prepareInvitation(roomId, source, args.requestId, requestKey);
    });
    return this.sendInvitation(ctx, prepared);
  }

  /** Re-entry derives identity from a fresh source message, never from a browser-supplied account.
   * @param {any} ctx @param {{roomId:string,eventId:string}} args */
  async rejoin(ctx, args) {
    this.ensure();
    if (!/^[a-f0-9-]{36}$/.test(args.roomId))
      fail("GAME_REQUEST_REQUIRED", 403);
    const source = this.authenticated(
        ctx,
        args.eventId,
        new RegExp("^重新加入游戏\\s+" + args.roomId + "$"),
      ),
      original = this.chatAccess(ctx, args.roomId);
    if (Object.entries(source).some(([key, value]) => original[key] !== value))
      fail("ROOM_UNAVAILABLE", 403);
    if (!this.status().ready) fail("GAME_SERVICE_UNAVAILABLE", 503);
    if (
      (this.launch && !this.policy.publicOrigin) ||
      (this.policy.publicOrigin && !this.status().externallyVerified)
    )
      fail("EXTERNAL_VERIFICATION_REQUIRED", 403);
    const requestId = args.eventId,
      requestKey = "rejoin:" + digest(JSON.stringify([source, requestId]));
    const previous = this.kernel.store.db
      .prepare("SELECT data FROM game_host_requests WHERE id=?")
      .get(requestKey);
    if (previous) return JSON.parse(previous.data).result;
    const prepared = this.kernel.store.transaction(() => {
      this.requestCapacity();
      return this.prepareInvitation(args.roomId, source, requestId, requestKey);
    });
    return this.sendInvitation(ctx, prepared);
  }
  /** @param {string} roomId @param {any} source @param {string} requestId @param {string} requestKey */
  prepareInvitation(roomId, source, requestId, requestKey) {
    const room = this.kernel.store.room(roomId),
      owner = this.kernel.actor(room.owner);
    // Minting also revokes outstanding group challenges; no seat or game state is replaced.
    const invitation = this.identity.invite(
      roomId,
      owner,
      room.participants[0].participantId,
    );
    let url =
      (this.policy.publicOrigin || `http://127.0.0.1:${this.policy.port}`) +
      "/rooms/" +
      roomId;
    if (!source.group) {
      url +=
        "?binding=" +
        invitation.bindingId +
        "&invite=" +
        // The unified sender converts Markdown; encode underscores before it sees the URL.
        encodeURIComponent(invitation.invite).replace(/_/g, "%5F");
    }
    const result = { roomId, delivery: "pending", requestId };
    // Persist before sending. A crash/unknown receipt never mints a replacement secret.
    this.kernel.store.db
      .prepare("INSERT INTO game_host_requests VALUES(?,?)")
      .run(
        requestKey,
        JSON.stringify({ createdAt: this.runtime.now(), result }),
      );
    return { result, url, requestKey };
  }
  /** @param {any} ctx @param {any} prepared */
  async sendInvitation(ctx, { result, url, requestKey }) {
    const requestId = result.requestId;
    try {
      const receipt = await this.runtime.send(
        ctx,
        {
          requestId: "game-invite:" + requestId,
          text:
            "五子棋邀请：" +
            url +
            "\n打开后请私聊原 QQ 角色发送网页显示的确认口令；群游戏也须私聊。",
        },
        { archiveBody: "[网页游戏邀请已投递；私密链接不进入聊天上下文]" },
      );
      result.delivery = "sent";
      Object.assign(result, { receipt });
    } catch {
      result.delivery = "unknown";
    }
    this.kernel.store.db
      .prepare("UPDATE game_host_requests SET data=? WHERE id=?")
      .run(
        JSON.stringify({ createdAt: this.runtime.now(), result }),
        requestKey,
      );
    return result;
  }
  /** New-room rate limits are shared by senders in the same authenticated source conversation. @param {any} source */
  sourceCapacity(source) {
    const key = digest(
      canonical([
        source.agentId,
        source.connectionId,
        source.accountId,
        source.backendId,
        source.conversation,
      ]),
    );
    const now = this.runtime.now();
    this.kernel.store.db.exec(
      "CREATE TABLE IF NOT EXISTS game_source_rates(id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, count INTEGER NOT NULL)",
    );
    this.kernel.store.db
      .prepare("DELETE FROM game_source_rates WHERE started_at<=?")
      .run(now - 60000);
    if (
      Number(
        this.kernel.store.db
          .prepare("SELECT count(*) AS n FROM game_source_rates")
          .get().n,
      ) >= 4096
    )
      fail("GAME_SOURCE_RATE_LIMIT", 429);
    const row = this.kernel.store.db
      .prepare("SELECT count FROM game_source_rates WHERE id=?")
      .get(key);
    if (Number(row?.count || 0) >= 3) fail("GAME_SOURCE_RATE_LIMIT", 429);
    this.kernel.store.db
      .prepare(
        "INSERT INTO game_source_rates VALUES(?,?,1) ON CONFLICT(id) DO UPDATE SET count=count+1",
      )
      .run(key, now);
  }
  /** @param {any} ctx @param {string} roomId */
  chatAccess(ctx, roomId) {
    this.ensure();
    const a = this.runtime.assertActive(ctx),
      source = this.source(roomId);
    if (source.agentId !== a.id || source.conversation !== ctx.conversation)
      fail("ROOM_UNAVAILABLE", 403);
    const reason = this.permission(source, ctx);
    if (reason) fail(reason, 403);
    return source;
  }
  /** @param {any} ctx @returns {string[]} */
  chatRoomIds(ctx) {
    if (!this.kernel || !this.policy.enabled || this.closed) return [];
    const agent = this.runtime.assertActive(ctx);
    const rooms = this.kernel.store.db
      .prepare(
        `SELECT source.id,source.data FROM game_host_rooms source JOIN game_rooms room ON room.id=source.id
      WHERE json_extract(source.data,'$.agentId')=? AND json_extract(source.data,'$.conversation')=?`,
      )
      .all(agent.id, ctx.conversation);
    return rooms.flatMap(
      (/** @type {{id:string,data:string}} */ { id, data }) =>
        this.permission(JSON.parse(data), ctx) ? [] : [id],
    );
  }
  /** @param {any} ctx @param {any} args */
  view(ctx, args) {
    this.chatAccess(ctx, args.roomId);
    return this.kernel.view(
      args.roomId,
      this.kernel.actor("agent:" + ctx.agentId),
    );
  }
  /** @param {any} ctx @param {any} args */
  closeRoom(ctx, args) {
    this.chatAccess(ctx, args.roomId);
    const room = this.kernel.store.room(args.roomId),
      key = "close:" + digest(JSON.stringify([args.roomId, args.requestId]));
    const old = this.kernel.store.db
      .prepare("SELECT data FROM game_host_requests WHERE id=?")
      .get(key);
    const action = old
      ? JSON.parse(old.data).action
      : {
          actionId: args.requestId,
          expectedRevision: room.revision,
          action: { type: "room.close", payload: {} },
        };
    if (!old) {
      this.requestCapacity();
    }
    if (!old)
      this.kernel.store.db
        .prepare("INSERT INTO game_host_requests VALUES(?,?)")
        .run(key, JSON.stringify({ createdAt: this.runtime.now(), action }));
    return this.kernel.act(room.id, this.kernel.actor(room.owner), action);
  }
  /** Trusted transport intake, before any model is woken. @param {any} a @param {any} e @param {any} archived */
  async command(a, e, archived) {
    const text = e.segments
      .filter((/** @type {any} */ s) => s.type === "text")
      .map((/** @type {any} */ s) => s.data?.text || "")
      .join("")
      .normalize("NFKC")
      .replace(/\s+/gu, " ")
      .trim();
    const match =
      /^确认游戏\s+([a-f0-9-]{36})\s+([a-f0-9-]{36})\s+([A-Za-z0-9_-]{43})$/.exec(
        text,
      );
    const create = /^下五子棋[！!。]?$/.test(text),
      rejoin = /^重新加入游戏\s+([a-f0-9-]{36})$/.exec(text);
    if (!match && !create && !rejoin) return false;
    if (!this.policy.enabled || !a.games.enabled) return !!match;
    if (this.runtime.blockers(a, e.conversation).length) return true;
    this.ensure();
    if (match) {
      try {
        const source = this.source(match[1]);
        if (
          source.group &&
          source.senderId === e.senderId &&
          source.conversation === e.conversation &&
          this.runtime.blockers(a, "private:" + source.senderId).length
        )
          fail("BINDING_PRIVATE_UNAVAILABLE", 403);
        if (
          this.permission(source) ||
          source.agentId !== a.id ||
          source.connectionId !== a.connectionId ||
          (source.group
            ? e.conversation !== "private:" + source.senderId
            : source.conversation !== e.conversation) ||
          source.senderId !== e.senderId
        )
          fail("BINDING_SOURCE_DENIED", 403);
        const room = this.kernel.store.room(match[1]);
        const confirmation = this.identity.confirm(
          match[1],
          match[2],
          match[3],
          this.kernel.actor(room.owner),
        );
        this.runtime.trackJob(
          this.runtime.withContext(
            a.id,
            e.conversation,
            async (/** @type {any} */ ctx) => {
              await this.runtime.send(
                ctx,
                {
                  requestId: "game-confirm:" + archived.id,
                  text:
                    "游戏网页验证码：" +
                    confirmation.code +
                    "\n仅在你本人打开的游戏网页输入。不要把验证码告诉他人；未申请加入请忽略。有效期5分钟。",
                },
                { archiveBody: "[游戏身份确认回执；验证码不进入聊天上下文]" },
              );
            },
          ),
          "game-confirmation",
        );
      } catch (error) {
        const message =
          error instanceof Error &&
          error.message === "BINDING_PRIVATE_UNAVAILABLE"
            ? "游戏身份确认暂不可用：原发起人的私聊准入、暂停或静默设置阻止确认，请联系部署者检查；群内不会发送验证码。"
            : error instanceof Error &&
                error.message === "BINDING_SOURCE_DENIED"
              ? "游戏身份确认失败：仅限原游戏发起人确认；群游戏请将本人网页口令私聊原角色，验证码不在群内发送。"
              : error instanceof Error &&
                  error.message === "INVITATION_UNAVAILABLE"
                ? "游戏身份确认已过期或失效，请在原 QQ 会话发送：重新加入游戏 <房间编号>。"
                : "游戏身份确认无效或已使用，请核对本人网页，必要时重新加入游戏。";
        this.runtime.trackJob(
          this.runtime.withContext(
            a.id,
            e.conversation,
            async (/** @type {any} */ ctx) => {
              await this.runtime.send(ctx, {
                requestId: "game-confirm-rejected:" + archived.id,
                text: message,
              });
            },
          ),
          "game-confirmation-rejected",
        );
      }
      return true;
    }
    if (
      e.conversation.startsWith("group:") &&
      !this.runtime.conversations.addressed(
        a,
        e,
        this.runtime.connection(a.connectionId).accountId,
      )
    )
      return false;
    this.runtime.trackJob(
      this.runtime.withContext(
        a.id,
        e.conversation,
        async (/** @type {any} */ ctx) => {
          const task = rejoin
            ? this.rejoin(ctx, { roomId: rejoin[1], eventId: archived.id })
            : this.create(ctx, {
                eventId: archived.id,
                requestId: randomUUID(),
                gameType: "gomoku",
                options: {},
              });
          await task.catch(async (/** @type {any} */ error) => {
            const code = /^[A-Z_]+$/.test(error.message)
              ? error.message
              : "GAME_CREATE_UNAVAILABLE";
            await this.runtime
              .send(ctx, {
                requestId: "game-unavailable:" + archived.id,
                text:
                  "暂时无法进入游戏：" +
                  code +
                  "。请联系部署者检查游戏入口与角色设置。",
              })
              .catch(() => {});
          });
        },
      ),
      "game-command",
    );
    return true;
  }
  requestCapacity() {
    // Tombstones outlive the short source ticket, so expiry cannot silently recreate a room.
    this.kernel.store.db
      .prepare(
        "DELETE FROM game_host_requests WHERE json_extract(data,'$.createdAt')<?",
      )
      .run(this.runtime.now() - 7 * 86400000);
    if (
      Number(
        this.kernel.store.db
          .prepare("SELECT count(*) AS n FROM game_host_requests")
          .get().n,
      ) >= 4096
    )
      fail("GAME_REQUEST_CAPACITY", 429);
  }
  /** Unknown remote games do not own the local chat execution slot. @param {string} backendId */
  busy(backendId) {
    return [...this.worker.active.values()].some(
      (ctx) => ctx.backendId === backendId,
    );
  }
  tick() {
    if (this.closed) return;
    if (!this.policy.enabled) {
      this.refreshAccess();
      for (const ctx of this.worker.active.values()) ctx.controller.abort();
      return;
    }
    this.ensure();
    this.refreshAccess();
    this.refreshAvatars();
    for (const [runId, ctx] of this.worker.active) {
      const row = this.kernel.store.db
        .prepare(
          "SELECT id FROM game_jobs WHERE json_extract(data,'$.run.runId')=?",
        )
        .get(runId);
      if (!row || this.gate(this.jobs.get(row.id))) ctx.controller.abort();
    }
    if (this.pumping) return;
    this.pumping = true;
    this.runtime.trackJob(
      this.pump().finally(() => {
        this.pumping = false;
      }),
      "games",
    );
  }
  /** @param {string} id @param {string} reason */
  abandon(id, reason) {
    this.ensure();
    const job = this.jobs.get(id);
    if (this.worker.active.has(job.run?.runId)) fail("GAME_BACKEND_BUSY", 409);
    return this.jobs.abandon(id, reason);
  }
  /** The public child supplies only authenticated ownership; source permissions are rechecked here.
   * @param {string} roomId @param {string} principal */
  async retryOwner(roomId, principal) {
    this.ensure();
    const room = this.kernel.store.room(roomId);
    if (room.owner !== principal) fail("ROOM_OWNER_REQUIRED", 403);
    const reason = this.permission(this.source(roomId));
    if (reason) fail(reason, 403);
    if (!room.decision) fail("GAME_JOB_NOT_RUNNABLE", 409);
    const job = this.jobs.get(room.decision.decisionId);
    if (!(
      (job.status === "model_failed" && job.run?.terminal === true) ||
      (job.status === "delivery_failed" && !job.run)
    ))
      fail("GAME_OUTCOME_UNKNOWN", 409);
    if (!this.jobs.ownerRetryable(job.decisionId))
      fail("GAME_RETRY_LIMIT", 409);
    this.jobs.receive(job.decisionId);
    const task = this.worker.run(job.decisionId);
    this.runtime.trackWork(task);
    return this.jobs.publicStatus(roomId);
  }
  /** An administrator may retry only after exact native terminal proof. @param {string} id */
  async retry(id) {
    this.ensure();
    const job = this.jobs.get(id);
    if (this.worker.active.has(job.run?.runId)) fail("GAME_BACKEND_BUSY", 409);
    if (job.run && !job.run.terminal) {
      const backend = this.runtime.backendConnections.adapter(
        this.runtime.agent(job.agentId),
      );
      if ((await backend.gameRunState?.(job.run))?.terminal !== true)
        fail("GAME_OUTCOME_UNKNOWN", 409);
      this.jobs.settle(job.run, { terminal: true, code: "GAME_RUN_TERMINAL" });
    }
    if (!this.jobs.current(this.jobs.get(id))) return { status: "invalidated" };
    this.jobs.receive(id);
    const task = this.worker.run(id);
    this.runtime.trackWork(task);
    await task;
    return this.jobs.publicStatus(job.roomId);
  }
  async pump() {
    this.kernel.sweep();
    await this.jobs.dispatch(async (/** @type {string} */ id) =>
      this.jobs.receive(id),
    );
    for (const row of this.kernel.store.db
      .prepare(
        "SELECT id FROM game_jobs WHERE status IN ('queued','blocked','model_failed')",
      )
      .all()) {
      const job = this.jobs.get(row.id);
      if (
        !this.jobs.current(job) ||
        (job.status === "model_failed" && !this.jobs.automaticRetry(row.id))
      )
        continue;
      const task = this.worker.run(row.id).catch(() => {});
      this.runtime.trackWork(task);
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    if (this.child) {
      if (this.child.connected) this.child.disconnect();
      await new Promise((resolve) => {
        if (
          this.child.exitCode !== null ||
          this.child.signalCode !== null ||
          !this.child.pid
        )
          return resolve(null);
        this.child.once("exit", resolve);
      });
    }
    this.kernel?.close();
  }
}
/** Redact before persistence, including gateway echoes whose delivery outcome is unknown. @param {string} body */
export function sensitiveGameMessage(body) {
  return /游戏网页验证码[：:]|确认游戏\s+[a-f0-9-]{36}|\/rooms\/[a-f0-9-]{36}\?[^\s]*invite=/.test(
    body.normalize("NFKC"),
  );
}
