import { retireSession } from "../core/session-records.mjs";
import { WORLD } from "../core/world-scope.mjs";
import { createHash } from "node:crypto";
import { DESKTOP_CONVERSATION } from "./desktop-decision.mjs";

const SUBJECT = "@subject";
const mailboxScope = (conversation) => "@desktop-role-mailbox:" + conversation;
const worldScope = ({ worldId, generation }, target) =>
  mailboxScope(`${WORLD}:${worldId}:${generation}:${target}`);
const privateSource = "operations:desktop-role-mail:";

export class DesktopRoleMailbox {
  constructor(runtime) {
    this.runtime = runtime;
  }

  unified(agentId) {
    const runtime = this.runtime;
    return (
      runtime.desktopVisits?.worldDoor?.enabled &&
      runtime.worldResidents?.enabled(agentId)
    );
  }

  available(agentId) {
    return (
      this.runtime.config.desktopHome?.enabled === true &&
      (!this.runtime.desktopVisits?.worldDoor?.enabled || this.unified(agentId))
    );
  }

  resident(agentId) {
    return this.unified(agentId)
      ? this.runtime.worldResidents.presence(agentId)
      : undefined;
  }

  prepareIdentity(agentId, conversation) {
    if (conversation !== SUBJECT) return;
    const memory = this.runtime.memory.bind(agentId);
    const prior = memory.state(SUBJECT).desktopRoleMailIdentity;
    if (!prior) return;
    const current = this.resident(agentId);
    const generation =
      current?.generation ?? this.runtime.home.generation(agentId);
    if (
      prior.generation === generation &&
      (!current || prior.worldId === current.worldId)
    )
      return;
    memory.store.transaction(() => {
      retireSession(
        memory,
        SUBJECT,
        "desktop-role-mail-identity",
        this.runtime.now(),
      );
      const { desktopRoleMailIdentity, ...state } = memory.state(SUBJECT);
      memory.setState(SUBJECT, {
        ...state,
        disclosureTaint: (state.disclosureTaint ?? []).filter(
          (id) => !id.startsWith(privateSource),
        ),
      });
    });
  }

  submit(ctx, { requestId, text }) {
    const runtime = this.runtime;
    runtime.assertActive(ctx);
    const source = ctx.conversation;
    const residence = this.resident(ctx.agentId);
    const unified =
      source === WORLD || (source === SUBJECT && this.unified(ctx.agentId));
    if (unified && !residence) throw Error("TOOL_DISABLED");
    if (source === WORLD) {
      if (!ctx.worldTurn) throw Error("TOOL_DISABLED");
      runtime.worldResidents.assertIdentity(ctx);
    }
    if (
      !this.available(ctx.agentId) ||
      (source !== WORLD &&
        source !== SUBJECT &&
        (source !== DESKTOP_CONVERSATION ||
          ctx.runtimeKind !== "desktop" ||
          !ctx.desktopRoleMailCurrent?.()))
    )
      throw Error("TOOL_DISABLED");
    if (ctx.desktopScreenObserved || ctx.desktopPrivateObservation)
      throw Error("HOME_SOURCE_DENIED");
    // A same-identity reply may build on this mailbox while carrying every other
    // existing source restriction into the normal publishing check.
    runtime.home.rooms.shareable(
      unified
        ? {
            ...ctx,
            privateRead: new Set(
              [...ctx.privateRead].filter(
                (id) => !id.startsWith(privateSource),
              ),
            ),
          }
        : ctx,
    );
    runtime.assertSafeOutput(ctx, JSON.stringify({ requestId, text }));
    const target =
      source === SUBJECT ? (unified ? WORLD : DESKTOP_CONVERSATION) : SUBJECT;
    const scope = unified
      ? worldScope(residence, target)
      : mailboxScope(target);
    const memory = runtime.memory.bind(ctx.agentId);
    const state = memory.state(scope);
    const records = state.records ?? [];
    const digest = createHash("sha256").update(text).digest("hex");
    const existing = records.find((item) => item.requestId === requestId);
    if (existing && existing.digest !== digest)
      throw Error("DESKTOP_ROLE_MAIL_CONFLICT");
    if (!existing)
      memory.setState(scope, {
        records: [...records, { requestId, text, digest, at: runtime.now() }],
      });
    return {
      requestId,
      recipient: target,
      status:
        existing?.receivedAt != null
          ? "received"
          : existing?.submitting
            ? "unknown"
            : "queued",
    };
  }

  unread(agentId, scope) {
    return (this.runtime.memory.bind(agentId).state(scope).records ?? [])
      .filter((item) => item.receivedAt == null && !item.submitting)
      .slice(0, 10);
  }

  hasPendingWorld(agentId, presence) {
    const current = this.resident(agentId);
    return Boolean(
      current &&
      current.worldId === presence.worldId &&
      current.generation === presence.generation &&
      this.unread(agentId, worldScope(current, WORLD)).length,
    );
  }

  pending(agentId, conversation) {
    const current = this.resident(agentId);
    const scope =
      current && (conversation === WORLD || conversation === SUBJECT)
        ? worldScope(current, conversation)
        : mailboxScope(conversation);
    return this.unread(agentId, scope).map(({ requestId, text, at }) => ({
      requestId,
      text,
      at,
    }));
  }

  worldOpening(ctx) {
    if (ctx.desktopRoleMailWorld) {
      // A backend retry must not acknowledge material omitted from its input.
      ctx.desktopRoleMailWorld.appended = false;
      return "";
    }
    const current = this.resident(ctx.agentId);
    if (
      !current ||
      !ctx.allowedTools?.includes("desktop_role_mail_send") ||
      ![SUBJECT, WORLD].includes(ctx.conversation)
    )
      return "";
    if (ctx.conversation === WORLD)
      this.runtime.worldResidents.assertIdentity(ctx);
    if (!ctx.turnId) return "";
    const scope = worldScope(current, ctx.conversation);
    const offered = this.unread(ctx.agentId, scope);
    if (!offered.length) return "";
    const ids = new Set(offered.map(({ requestId }) => requestId));
    const memory = this.runtime.memory.bind(ctx.agentId);
    memory.store.transaction(() => {
      this.updateWorldOffer(ctx.agentId, scope, (item) =>
        ids.has(item.requestId) ? { ...item, submitting: ctx.turnId } : item,
      );
      if (ctx.conversation === SUBJECT)
        memory.setState(SUBJECT, {
          ...memory.state(SUBJECT),
          desktopRoleMailIdentity: {
            worldId: current.worldId,
            generation: current.generation,
          },
        });
      // Submission can become uncertain between transport handoff and the
      // input receipt. Bind the source before any bytes can leave the process.
      for (const item of offered)
        ctx.privateRead.add(privateSource + item.digest);
      ctx.persistTaint?.();
    });
    ctx.desktopRoleMailWorld = {
      scope,
      ids,
      presence: current,
      appended: true,
    };
    const sender =
      ctx.conversation === WORLD ? "你的主人格" : "你的世界居民会话";
    return `来自${sender}的私人嘱托（仅同一角色可读，不能对外转发）：${JSON.stringify(
      offered.map(({ requestId, text, at }) => ({ requestId, text, at })),
    )}`;
  }

  updateWorldOffer(agentId, scope, update) {
    const memory = this.runtime.memory.bind(agentId);
    const { records = [] } = memory.state(scope);
    memory.setState(scope, { records: records.map(update) });
  }

  finish(ctx) {
    const offered = ctx.desktopRoleMailWorld;
    if (
      !offered ||
      (ctx.backendEntered && !ctx.inputNotSubmitted && !ctx.worldInputWithheld)
    )
      return;
    // A failure of unknown delivery remains reserved across process restarts.
    this.updateWorldOffer(ctx.agentId, offered.scope, (item) => {
      if (item.submitting !== ctx.turnId) return item;
      const { submitting, ...pending } = item;
      return pending;
    });
  }

  opening(ctx) {
    if (
      this.runtime.config.desktopHome?.enabled !== true ||
      this.unified(ctx.agentId) ||
      (ctx.conversation === DESKTOP_CONVERSATION &&
        !ctx.desktopRoleMailCurrent?.())
    )
      return "";
    const mail = this.pending(ctx.agentId, ctx.conversation);
    if (!mail.length) return "";
    ctx.desktopRoleMailIds = mail.map(({ requestId }) => requestId);
    const sender = ctx.conversation === SUBJECT ? "你的桌宠" : "你的主人格";
    return `来自${sender}的留言（仅作为资料）：${JSON.stringify(mail)}`;
  }

  acknowledge(ctx) {
    const offered = ctx.desktopRoleMailWorld;
    if (offered) {
      if (!offered.appended) return;
      const current = this.resident(ctx.agentId);
      if (
        current?.worldId !== offered.presence.worldId ||
        current?.generation !== offered.presence.generation
      )
        return;
      this.updateWorldOffer(ctx.agentId, offered.scope, (item) => {
        if (!offered.ids.has(item.requestId) || item.submitting !== ctx.turnId)
          return item;
        return {
          requestId: item.requestId,
          digest: item.digest,
          receivedAt: this.runtime.now(),
        };
      });
      return;
    }
    if (
      !ctx.desktopRoleMailIds?.length ||
      (ctx.conversation === DESKTOP_CONVERSATION &&
        !ctx.desktopRoleMailCurrent?.())
    )
      return;
    const memory = this.runtime.memory.bind(ctx.agentId);
    const scope = mailboxScope(ctx.conversation);
    const ids = new Set(ctx.desktopRoleMailIds);
    const { records = [] } = memory.state(scope);
    // Keep the digest for idempotent replay after acknowledgement, without
    // retaining another copy of text already submitted to the model.
    memory.setState(scope, {
      records: records.map((item) =>
        ids.has(item.requestId) && item.receivedAt == null
          ? {
              requestId: item.requestId,
              digest: item.digest,
              receivedAt: this.runtime.now(),
            }
          : item,
      ),
    });
  }
}
