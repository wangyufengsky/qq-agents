import { retireSession } from "../core/session-records.mjs";
import { WORLD } from "../core/world-scope.mjs";
import { DESKTOP_ROLE_MAIL } from "../tools/names.mjs";
import { createHash } from "node:crypto";
import { DESKTOP_CONVERSATION } from "./desktop-decision.mjs";

const SUBJECT = "@subject";
const mailboxScope = (conversation) => "@desktop-role-mailbox:" + conversation;
const worldScope = ({ worldId, generation }, target) =>
  mailboxScope(`${WORLD}:${worldId}:${generation}:${target}`);
const privateSource = "operations:desktop-role-mail:";
const draftScope = (identity, source) =>
  worldScope(identity, "draft:" + source);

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
    if (![SUBJECT, WORLD].includes(conversation)) return;
    const memory = this.runtime.memory.bind(agentId);
    const state = memory.state(conversation);
    const taint = state.disclosureTaint ?? [];
    if (
      !state.desktopRoleMailIdentity &&
      !taint.some((id) => id.startsWith(privateSource))
    )
      return;
    // Older builds mixed private mail with the ordinary native history.
    // Preserve that archive, but never let a clean turn continue its handle.
    retireSession(
      memory,
      conversation,
      "desktop-role-mail-isolation",
      this.runtime.now(),
    );
    const { desktopRoleMailIdentity, ...updated } = memory.state(conversation);
    memory.setState(conversation, {
      ...updated,
      disclosureTaint: taint.filter((id) => !id.startsWith(privateSource)),
    });
  }

  hasPendingFor(ctx) {
    if (
      !this.available(ctx.agentId) ||
      !ctx.allowedTools?.includes(DESKTOP_ROLE_MAIL) ||
      ![SUBJECT, WORLD].includes(ctx.conversation)
    )
      return false;
    const current = this.resident(ctx.agentId);
    if (!current) return false;
    if (ctx.conversation === WORLD) {
      const bound = ctx.worldTurn?.presence;
      if (
        bound?.worldId !== current.worldId ||
        bound.generation !== current.generation
      )
        return false;
    }
    return Boolean(this.pendingCount(ctx.agentId, current, ctx.conversation));
  }

  pendingCount(agentId, current, conversation) {
    return (
      this.unread(agentId, worldScope(current, conversation)).length +
      this.unread(agentId, draftScope(current, conversation)).length
    );
  }

  draftOperation(ctx, current, target, action, requestId) {
    if (action === "prepare" && ctx.desktopRoleMailPrivate)
      throw Error("TOOL_DISABLED");
    const memory = this.runtime.memory.bind(ctx.agentId);
    const sent = memory
      .state(worldScope(current, target))
      .records?.find((row) => row.requestId === requestId);
    const receipt = (status) => ({ requestId, recipient: target, status });
    if (sent)
      return receipt(
        sent.receivedAt != null
          ? "received"
          : sent.submitting
            ? "unknown"
            : "queued",
      );
    const scope = draftScope(current, ctx.conversation);
    const records = memory.state(scope).records ?? [];
    const existing = records.find((row) => row.requestId === requestId);
    if (existing)
      return receipt(
        existing.receivedAt != null
          ? "reviewed"
          : existing.submitting
            ? "unknown"
            : "prepared",
      );
    if (action === "status") return receipt("unknown");
    memory.setState(scope, {
      records: [...records, { requestId, at: this.runtime.now() }],
    });
    return receipt("prepared");
  }

  legacyReceipt(memory, residence, target, requestId, digest) {
    const legacyTarget = target === WORLD ? DESKTOP_CONVERSATION : SUBJECT;
    const { records = [] } = memory.state(mailboxScope(legacyTarget));
    const archived = { requestId, recipient: target, status: "archived" };
    if (!Array.isArray(records))
      return { ...archived, contentUnverified: true };
    const sameId = records.filter((item) => item?.requestId === requestId);
    if (!sameId.length) return;
    const [old] = sameId;
    // Earlier rows kept only a stable role key. Never confirm their digest or
    // delivery status to a possibly newer generation, or enqueue them again.
    if (sameId.length !== 1 || old.generation !== residence.generation)
      return { ...archived, identityUnverified: true };
    const received =
      Number.isSafeInteger(old.receivedAt) && old.receivedAt >= 0;
    if (
      typeof old.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(old.digest) ||
      (!received &&
        (old.receivedAt != null ||
          typeof old.text !== "string" ||
          createHash("sha256").update(old.text).digest("hex") !== old.digest))
    )
      return { ...archived, contentUnverified: true };
    if (digest !== undefined && old.digest !== digest)
      throw Error("DESKTOP_ROLE_MAIL_CONFLICT");
    return received
      ? { requestId, recipient: target, status: "received", legacy: true }
      : { ...archived, legacyStatus: "pending" };
  }

  addressedByPrivateTurn(ctx, residence, requestId) {
    const offers = ctx.desktopRoleMailWorld?.offers ?? [];
    return offers.some(
      ({ scope, ids }) =>
        scope === worldScope(residence, ctx.conversation) ||
        (scope === draftScope(residence, ctx.conversation) &&
          ids.has(requestId)),
    );
  }

  submit(ctx, { action = "send", requestId, text }) {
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
      ctx.desktopRoleMailPrivate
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
    const memory = runtime.memory.bind(ctx.agentId);
    if (action !== "send") {
      if (!unified || text !== undefined) throw Error("TOOL_DISABLED");
      return (
        this.legacyReceipt(memory, residence, target, requestId) ??
        this.draftOperation(ctx, residence, target, action, requestId)
      );
    }
    if (
      typeof text !== "string" ||
      (unified && ctx.backendEntered && !ctx.desktopRoleMailPrivate) ||
      (ctx.desktopRoleMailPrivate &&
        !this.addressedByPrivateTurn(ctx, residence, requestId))
    )
      throw Error("TOOL_DISABLED");
    const scope = unified
      ? worldScope(residence, target)
      : mailboxScope(target);
    const digest = createHash("sha256").update(text).digest("hex");
    if (unified) {
      const prior = this.legacyReceipt(
        memory,
        residence,
        target,
        requestId,
        digest,
      );
      if (prior) return prior;
    }
    const state = memory.state(scope);
    const records = state.records ?? [];
    const existing = records.find((item) => item.requestId === requestId);
    if (existing && existing.digest !== digest)
      throw Error("DESKTOP_ROLE_MAIL_CONFLICT");
    if (!existing)
      memory.setState(scope, {
        records: [
          ...records,
          {
            requestId,
            text,
            digest,
            at: runtime.now(),
            ...(!unified && {
              generation: runtime.home.generation(ctx.agentId),
            }),
          },
        ],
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
      this.pendingCount(agentId, current, WORLD),
    );
  }

  pending(agentId, conversation) {
    const current = this.resident(agentId);
    const scope =
      current && (conversation === WORLD || conversation === SUBJECT)
        ? worldScope(current, conversation)
        : mailboxScope(conversation);
    const incoming = this.unread(agentId, scope);
    const drafts =
      current && (conversation === WORLD || conversation === SUBJECT)
        ? this.unread(agentId, draftScope(current, conversation))
        : [];
    return [...incoming, ...drafts].map(({ requestId, text, at }) => ({
      requestId,
      ...(text !== undefined && { text }),
      at,
    }));
  }

  worldOpening(ctx) {
    if (ctx.desktopRoleMailWorld) {
      // A backend retry must not acknowledge material omitted from its input.
      ctx.desktopRoleMailWorld.appended = false;
      return "";
    }
    if (!ctx.desktopRoleMailPrivate || !this.hasPendingFor(ctx)) return "";
    const current = this.resident(ctx.agentId);
    if (ctx.conversation === WORLD)
      this.runtime.worldResidents.assertIdentity(ctx);
    if (!ctx.turnId) return "";
    const scope = worldScope(current, ctx.conversation);
    const outbox = draftScope(current, ctx.conversation);
    const incoming = this.unread(ctx.agentId, scope);
    const outgoing = this.unread(ctx.agentId, outbox);
    if (!incoming.length && !outgoing.length) return "";
    const offers = [
      { scope, records: incoming },
      { scope: outbox, records: outgoing },
    ]
      .filter(({ records }) => records.length)
      .map(({ scope, records }) => ({
        scope,
        ids: new Set(records.map(({ requestId }) => requestId)),
      }));
    this.runtime.memory.bind(ctx.agentId).store.transaction(() => {
      for (const { scope, ids } of offers)
        this.updateWorldOffer(ctx.agentId, scope, (item) =>
          ids.has(item.requestId) ? { ...item, submitting: ctx.turnId } : item,
        );
    });
    for (const item of incoming)
      ctx.privateRead.add(privateSource + item.digest);
    ctx.desktopRoleMailWorld = { offers, presence: current, appended: true };
    const sender =
      ctx.conversation === WORLD ? "你的主人格" : "你的世界居民会话";
    return [
      incoming.length &&
        `来自${sender}的私人嘱托（仅同一角色可读，不能对外转发）：${JSON.stringify(
          incoming.map(({ requestId, text, at }) => ({ requestId, text, at })),
        )}`,
      outgoing.length &&
        `你准备了待撰写的私人嘱托。仅在本回合决定是否用原 requestId 和 action=send 写正文发送：${JSON.stringify(
          outgoing.map(({ requestId, at }) => ({ requestId, at })),
        )}`,
    ]
      .filter(Boolean)
      .join("\n\n");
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
    this.runtime.memory.bind(ctx.agentId).store.transaction(() => {
      for (const { scope } of offered.offers)
        this.updateWorldOffer(ctx.agentId, scope, (item) => {
          if (item.submitting !== ctx.turnId) return item;
          const { submitting, ...pending } = item;
          return pending;
        });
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
      for (const { scope, ids } of offered.offers)
        this.updateWorldOffer(ctx.agentId, scope, (item) => {
          if (!ids.has(item.requestId) || item.submitting !== ctx.turnId)
            return item;
          return {
            requestId: item.requestId,
            ...(item.digest && { digest: item.digest }),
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
              ...(item.generation && { generation: item.generation }),
            }
          : item,
      ),
    });
  }
}
