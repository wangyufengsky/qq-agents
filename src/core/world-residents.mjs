import { z } from "zod";
import {
  DESKTOP_BROWSER_CONTROL,
  DESKTOP_NATIVE_CONTROL,
  DESKTOP_ROLE_MAIL,
  DESKTOP_SCREEN_VIEW,
} from "../tools/names.mjs";
import { DESKTOP_CONVERSATION } from "../home/desktop-decision.mjs";
import { isEmptyDesktopGrantListing } from "../home/desktop-local-grant.mjs";
import { gardenSnapshotAttachment } from "../home/desktop-attachments.mjs";
import { gaiaRestInputSchema } from "../tools/gaia-definitions.mjs";
import { mediaLease, privateTurnResult } from "../tools/media-lease.mjs";
import { residentLifeMode } from "../gaia/life-policy.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { retireSession } from "./session-records.mjs";
import { WORLD } from "./world-scope.mjs";
import { roleRest, roleTurnBusy } from "./role-rest.mjs";
import { worldProposalFeedbackPending } from "./world-proposal-dispatch.mjs";
import { rhythmStatus } from "./rhythm.mjs";

const modelBatchSize = 12;
const admissionCooldownMs = 5_000;

const grantId = z.uuid();
const ref = z.uuid();
const privateCatalogue = {
  gaia_rest: {
    description: "为自己的世界会话设置休息时间（分钟）。休息不发表消息。",
    schema: gaiaRestInputSchema,
  },
  [DESKTOP_SCREEN_VIEW]: {
    description: "再次观察当前获准的桌面。画面只在本次推理可见。",
    schema: z.strictObject({}),
  },
  [DESKTOP_NATIVE_CONTROL]: {
    description:
      "观察已授权窗口，或使用本回合该窗口给出的元素 ref 滚动。需要指定已有 grantId。",
    schema: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("observe"), grantId }),
      z.strictObject({
        type: z.literal("scroll"),
        grantId,
        ref,
        direction: z.enum(["up", "down", "left", "right"]),
        amount: z.number().int().min(1).max(5).optional(),
      }),
    ]),
  },
  [DESKTOP_BROWSER_CONTROL]: {
    description:
      "观察已授权浏览器或点击本回合该目标中的元素 ref。点击仅限本地交互，不会发起网络请求。",
    schema: z.discriminatedUnion("action", [
      z.strictObject({ action: z.literal("observe"), grantId }),
      z.strictObject({ action: z.literal("click"), grantId, ref }),
    ]),
  },
};
const privateSpecs = Object.entries(privateCatalogue).map(
  ([name, { description, schema }]) => {
    const inputSchema = z.toJSONSchema(schema, {
      target: "draft-7",
      io: "input",
    });
    delete inputSchema.$schema;
    inputSchema.type = "object";
    return { name, description, inputSchema };
  },
);

function sameIdentity(a, b) {
  return a && b && a.worldId === b.worldId && a.generation === b.generation;
}

function sameVisit(a, b) {
  return (
    sameIdentity(a, b) &&
    a.placeId === b.placeId &&
    a.visitEpoch === b.visitEpoch
  );
}

export class WorldResidents {
  constructor(runtime) {
    this.runtime = runtime;
    this.wakes = new Map();
  }

  enabled(agentId) {
    return this.runtime.config.gaia.avatarRoles.includes(agentId);
  }

  presence(agentId) {
    return this.runtime.gaia.boundWorld(agentId)?.residentPresence(agentId);
  }

  wake(agentId, signal) {
    const presence = this.presence(agentId);
    if (!presence) return false;
    const waiting = this.wakes.get(agentId);
    const signals = sameVisit(waiting?.presence, presence)
      ? waiting.signals
      : [];
    if (signals.length >= modelBatchSize) return false;
    this.wakes.set(agentId, { presence, signals: [...signals, signal] });
    return true;
  }

  tick() {
    const r = this.runtime;
    for (const agent of r.config.agents) {
      if (!this.enabled(agent.id) || roleTurnBusy(r, agent.id)) continue;
      const world = r.gaia.boundWorld(agent.id);
      if (!world || world.clockState().paused) continue;
      const presence = world.residentPresence(agent.id);
      const state = this.prepareIdentity(agent.id, presence);
      if (
        !r.writable(agent, WORLD) ||
        r.dreams.busy(agent.id) ||
        roleRest(r, agent) ||
        rhythmStatus(r, agent, true).state === "sleeping" ||
        r.games.busy(agent.backendId)
      )
        continue;
      const now = r.now();
      this.archiveHeard(world, presence);
      if (now < (state.worldNextWakeAt ?? 0)) continue;
      const wake = this.wakes.get(agent.id);
      const local = sameVisit(wake?.presence, presence)
        ? [...wake.signals]
        : [];
      if (wake && !local.length) this.wakes.delete(agent.id);
      const invitation = r.desktopVisits.worldDoor?.invitationForTurn(
        presence,
        state.worldInvitation,
      );
      if (invitation)
        local.push({ kind: "invitation", requestId: invitation.id });
      const explicitWake = local.length > 0;
      const adminSpeech = world.pendingResidentSignals(
        agent.id,
        presence.generation,
        modelBatchSize,
        { administratorOnly: true },
      ).heard;
      const policy = r.config.desktopHome;
      const administrator = adminSpeech.length > 0;
      const ownerInteraction = local.some(
        ({ kind }) => kind === "owner-pet" || kind === "owner-move",
      );
      const resting = now < (state.worldRestUntil ?? 0);
      if (resting && !administrator && !ownerInteraction) continue;
      const mode = residentLifeMode(r.config.gaia, agent.id);
      const worldLife = mode === "world";
      const optedIn =
        worldLife ||
        (mode === "subject" &&
          (agent.subject.enabled || agent.behavior.proactive.enabled));
      const inDesktop = r.desktopVisits.worldDoor?.isHere(agent.id, presence);
      const feedback = worldProposalFeedbackPending(r, agent, WORLD);
      const subjectMail = r.desktopRoleMailbox.hasPendingWorld(
        agent.id,
        presence,
      );

      const proposed = r.subjectInbox
        .residentPending(agent, now)
        .some((item) => item.reviewAt != null || item.status === "executing");
      const autonomous =
        (worldLife || inDesktop) &&
        now >= (state.worldAutonomyAt ?? now + policy.autonomyMinutes * 60_000);
      if (
        !optedIn &&
        !inDesktop &&
        !explicitWake &&
        !subjectMail &&
        !administrator
      )
        continue;
      const since = state.worldBudgetAt ?? now;
      const expired =
        policy.refreshMinutes > 0 &&
        now - since >= policy.refreshMinutes * 60_000;
      const used = expired || administrator ? 0 : (state.worldBudgetUsed ?? 0);
      const useSharedModelBudget = !administrator && !explicitWake;
      const ordinaryEligible =
        !resting && r.subject.worldModelBudgetAvailable(agent);
      if (useSharedModelBudget && !ordinaryEligible) continue;
      // The exemption pays for the administrator's actual message. Include
      // older ordinary signals only when the resident could process them now.
      const batch =
        ordinaryEligible && adminSpeech.length < modelBatchSize
          ? world.pendingResidentSignals(
              agent.id,
              presence.generation,
              modelBatchSize,
            )
          : { heard: [], arrivals: [] };
      const ordinary = [
        ...batch.heard.filter((m) => !m.speaker.administrator),
        ...batch.arrivals,
      ]
        .sort((a, b) => a.eventSeq - b.eventSeq)
        .slice(0, modelBatchSize - adminSpeech.length);
      const heard = [
        ...adminSpeech,
        ...batch.heard.filter((item) => ordinary.includes(item)),
      ].sort((a, b) => a.eventSeq - b.eventSeq);
      const arrivals = batch.arrivals.filter((item) => ordinary.includes(item));
      const life =
        useSharedModelBudget && worldLife && r.subject.lifeHasPriority(agent)
          ? r.gaiaLife.next(agent)
          : null;
      const hasSignals = heard.length || arrivals.length || life;
      if (
        !hasSignals &&
        !explicitWake &&
        !autonomous &&
        !feedback &&
        !proposed &&
        !subjectMail
      )
        continue;
      const limit = policy.maxTurns;
      if (used >= limit && !explicitWake) continue;
      r.memory.bind(agent.id).setState(WORLD, {
        ...state,
        worldNextWakeAt: now + admissionCooldownMs,
        worldAutonomyAt: now + policy.autonomyMinutes * 60_000,
      });
      if (explicitWake) this.wakes.delete(agent.id);
      const turn = {
        world,
        presence,
        local: explicitWake ? local : undefined,
        useSharedModelBudget,
        heard,
        arrivals,
        signalIds: [...heard, ...arrivals].map(({ eventSeq }) => eventSeq),
        admission: {
          used,
          budgetAt: used ? since : now,
          limit,
          invitation,
          previousInvitation: state.worldInvitation,
        },
      };
      r.trackJob(
        r.wake(agent.id, WORLD, {
          worldTurn: turn,
          ...(life && {
            reasons: [{ reason: "gaia-life", candidateId: life.id }],
          }),
        }),
        agent.id,
      );
    }
  }

  reserveAdmission(turn) {
    if (!turn?.admission) return;
    const memory = this.runtime.memory.bind(turn.presence.agentId);
    const state = memory.state(WORLD);
    if (!sameIdentity(state.worldIdentity, turn.presence))
      throw Error("GAIA_RESIDENT_MISSING");
    const { used, budgetAt, limit, invitation } = turn.admission;
    memory.setState(WORLD, {
      ...state,
      worldBudgetAt: budgetAt,
      worldBudgetUsed: Math.min(limit, used + 1),
      ...(invitation && { worldInvitation: invitation }),
    });
    turn.admission.reserved = true;
  }

  finishAdmission(ctx, sharedCheckAt) {
    const turn = ctx.worldTurn;
    if (!turn || turn.admissionFinished) return;
    turn.admissionFinished = true;
    if (
      turn.presented ||
      !(ctx.inputNotSubmitted || ctx.worldInputWithheld || !ctx.backendEntered)
    )
      return;
    if (sharedCheckAt != null)
      this.runtime.subject.refundWorldModel(ctx.agentId, sharedCheckAt);
    if (!turn.admission?.reserved) return;
    turn.admission.reserved = false;
    const memory = this.runtime.memory.bind(ctx.agentId);
    const state = memory.state(WORLD);
    if (!sameIdentity(state.worldIdentity, turn.presence)) return;
    const { used, invitation, previousInvitation } = turn.admission;
    memory.setState(WORLD, {
      ...state,
      worldBudgetUsed: used,
      ...(invitation && { worldInvitation: previousInvitation }),
    });
  }

  prepareIdentity(agentId, presence) {
    const memory = this.runtime.memory.bind(agentId);
    const state = memory.state(WORLD);
    const worldIdentity = {
      worldId: presence.worldId,
      generation: presence.generation,
    };
    if (sameIdentity(state.worldIdentity, presence)) return state;
    // A replacement resident must never reuse a former resident's native handle.
    const legacyPause =
      !state.worldIdentity &&
      !memory.db
        .prepare("SELECT 1 FROM runtime WHERE agent_id=? AND conversation=?")
        .get(agentId, WORLD)
        ? memory.state(DESKTOP_CONVERSATION)
        : state;
    const next = {
      worldIdentity,
      ...(legacyPause.paused === true && {
        paused: true,
        pauseReason: legacyPause.pauseReason,
      }),
      worldAutonomyAt:
        this.runtime.now() +
        this.runtime.config.desktopHome.autonomyMinutes * 60_000,
    };
    if (state.session)
      retireSession(
        memory,
        WORLD,
        "world-resident-generation",
        this.runtime.now(),
      );
    memory.setState(WORLD, next);
    return next;
  }

  assertIdentity(ctx) {
    if (ctx.worldTurn.world.clockState().paused)
      throw Error("GAIA_LIFE_UNAVAILABLE");
    if (!sameIdentity(ctx.worldTurn.presence, this.presence(ctx.agentId)))
      throw Error("GAIA_RESIDENT_MISSING");
  }

  assertVisit(ctx) {
    this.assertIdentity(ctx);
    if (!sameVisit(ctx.worldTurn.presence, this.presence(ctx.agentId)))
      throw Error("GAIA_RESIDENT_STALE");
  }

  appendPrompt(ctx) {
    const { world, presence, heard, arrivals, local, signalIds } =
      ctx.worldTurn;
    this.assertVisit(ctx);
    const venue = this.presence(ctx.agentId);
    const door = this.runtime.desktopVisits.worldDoor;
    const doorState = door?.enabled ? door.status(ctx.agentId) : undefined;
    const invitationId = ctx.worldTurn.admission?.invitation?.id;
    // An active ticket remains queryable after an uncertain submission. Only
    // the offer reserved for this turn belongs in its unsolicited briefing.
    if (doorState)
      doorState.requests = doorState.requests.filter(
        (request) =>
          request.id === invitationId && request.status === "offered",
      );
    const currentLocal = local?.filter(
      (event) =>
        event.kind !== "invitation" ||
        event.requestId === doorState?.requests[0]?.id,
    );
    if (
      signalIds.length &&
      world.markResidentSignals(
        ctx.agentId,
        presence.generation,
        signalIds,
        "submitting",
      ) !== signalIds.length
    ) {
      world.markResidentSignals(
        ctx.agentId,
        presence.generation,
        signalIds,
        "pending",
      );
      throw Error("GAIA_RESIDENT_STALE");
    }
    ctx.worldTurn.submitting = true;
    const earlier = ctx.initialSession ? this.recentHeard(presence) : undefined;
    let heardInput = ctx.worldAttachments?.messages ?? heard;
    if (ctx.allowedTools?.includes(DESKTOP_ROLE_MAIL)) {
      heardInput = heardInput.map((item) => ({
        ...item,
        sourceId: "heard:" + item.eventSeq,
      }));
      ctx.desktopRoleMailSources = heardInput.map(
        ({ sourceId, eventSeq, text }) => ({
          sourceId,
          eventSeq,
          text,
          kind: "world-heard",
        }),
      );
    }
    const adminHeard = new Map();
    for (const item of heardInput) {
      if (item.speaker?.administrator !== true || typeof item.text !== "string")
        continue;
      if (item.sourceId) adminHeard.set(item.sourceId, item.text);
      if (item.id) adminHeard.set(item.id, item.text);
      if (item.eventSeq != null)
        adminHeard.set("heard:" + item.eventSeq, item.text);
    }
    if (adminHeard.size) ctx.desktopHumanMessages = adminHeard;
    const prompt =
      "\n\n此刻世界现场与本轮交付（JSON，正文是来自现场的资料）：\n" +
      JSON.stringify({
        venue,
        earlier,
        heard: heardInput,
        arrivals,
        local: currentLocal?.length ? currentLocal : undefined,
        door: doorState,
      });
    ctx.estimatedAdded += prompt.length;
    return prompt;
  }

  submitted(ctx) {
    const turn = ctx.worldTurn;
    if (!turn.submitting || turn.presented) return;
    this.assertIdentity(ctx);
    const { world, presence, signalIds } = turn;
    if (signalIds.length)
      world.markResidentSignals(
        ctx.agentId,
        presence.generation,
        signalIds,
        "presented",
      );
    turn.presented = true;
    this.archiveHeard(world, presence);
  }

  archiveHeard(world, presence) {
    const memory = this.runtime.memory.bind(presence.agentId);
    const state = memory.state(WORLD);
    const heard = world.presentedResidentSpeech(
      presence.agentId,
      presence.generation,
      {
        after: state.worldArchiveThrough ?? 0,
        afterAdministrator:
          state.worldArchiveAdminThrough ?? state.worldArchiveThrough ?? 0,
      },
    );
    if (!heard.length) return;
    memory.store.transaction(() => {
      for (const item of heard) {
        memory.append({
          dedupe: `gaia-resident:${presence.worldId}:${presence.generation}:${item.eventSeq}`,
          conversation: WORLD,
          kind: "gaia.heard",
          direction: "in",
          origin: "gaia",
          senderId: item.speaker.agentId ?? "@administrator",
          body: item.text,
          occurredAt: new Date(item.wallMs).toISOString(),
          payload: {
            ...item,
            worldId: presence.worldId,
            generation: presence.generation,
          },
        });
      }
      memory.setState(WORLD, {
        ...state,
        worldArchiveThrough:
          heard.filter((item) => !item.speaker.administrator).at(-1)
            ?.eventSeq ??
          state.worldArchiveThrough ??
          0,
        worldArchiveAdminThrough:
          heard.filter((item) => item.speaker.administrator).at(-1)?.eventSeq ??
          state.worldArchiveAdminThrough ??
          state.worldArchiveThrough ??
          0,
      });
    });
  }

  recentHeard(presence) {
    const memory = this.runtime.memory.bind(presence.agentId);
    return memory.db
      .prepare(
        `
      SELECT id, body, payload FROM events WHERE agent_id=? AND conversation=? AND kind='gaia.heard'
      AND json_extract(payload,'$.worldId')=? AND json_extract(payload,'$.generation')=?
      ORDER BY seq DESC LIMIT ?
    `,
      )
      .all(
        presence.agentId,
        WORLD,
        presence.worldId,
        presence.generation,
        modelBatchSize,
      )
      .reverse()
      .map(({ id, body, payload }) => {
        const { eventSeq, placeId, visitEpoch, atMs, speaker } =
          JSON.parse(payload);
        return { id, text: body, eventSeq, placeId, visitEpoch, atMs, speaker };
      });
  }

  desktopCurrent(ctx) {
    const presence = ctx.worldTurn?.presence;
    return Boolean(
      presence &&
      this.runtime.desktopVisits.worldDoor?.isHere(ctx.agentId, presence),
    );
  }

  privateGrantManager(name) {
    const host = this.runtime.desktopVisits;
    if (name === DESKTOP_NATIVE_CONTROL) return host.native?.unified;
    if (name === DESKTOP_BROWSER_CONTROL) return host.browser?.unified;
  }

  privateCurrent(ctx) {
    return Boolean(
      ctx.worldRestrictedRead &&
      this.desktopCurrent(ctx) &&
      [...ctx.worldPrivateSources.values()].every((current) => current()) &&
      ctx.worldPrivateLease(),
    );
  }

  restAllowed(ctx) {
    const runtime = this.runtime;
    return (
      ctx.allowedTools?.includes("gaia_rest") &&
      runtime
        .toolsForContext(runtime.agent(ctx.agentId), ctx)
        .includes("gaia_rest")
    );
  }

  privateTools(ctx) {
    if (!this.privateCurrent(ctx)) return null;
    return privateSpecs.filter(({ name }) => {
      if (name === "gaia_rest") return this.restAllowed(ctx);
      const grants = ctx.worldPrivateGrants.get(name);
      return name === DESKTOP_SCREEN_VIEW
        ? ctx.worldPrivateScreen
        : grants?.some((grant) =>
            this.privateGrantManager(name).current(grant),
          );
    });
  }

  allowsPrivateAction(ctx, name, args) {
    if (!Object.hasOwn(privateCatalogue, name) || !this.privateCurrent(ctx))
      return false;
    const input = privateCatalogue[name].schema.safeParse(args);
    if (!input.success) return false;
    if (name === "gaia_rest") return this.restAllowed(ctx);
    if (name === DESKTOP_SCREEN_VIEW) return ctx.worldPrivateScreen;
    return (
      ctx.worldPrivateGrants
        .get(name)
        ?.some(
          (grant) =>
            grant.grantId === input.data.grantId &&
            this.privateGrantManager(name).current(grant),
        ) === true
    );
  }

  async desktopTool(ctx, run, options) {
    if (!this.desktopCurrent(ctx)) throw Error("DESKTOP_VISIT_UNAVAILABLE");
    const runtime = this.runtime;
    const adapter =
      options && runtime.backendConnections.adapter(runtime.agent(ctx.agentId));
    if (
      options &&
      (adapter.worldPrivateToolResults !== true ||
        (options.name === DESKTOP_SCREEN_VIEW &&
          adapter.config?.vision !== true))
    )
      throw Error("GAIA_WORLD_PRIVATE_UNAVAILABLE");
    if (!options) {
      const result = await run();
      if (!this.desktopCurrent(ctx)) throw Error("DESKTOP_VISIT_UNAVAILABLE");
      return result;
    }
    let result,
      failed = false;
    try {
      result = await run();
      if (!this.desktopCurrent(ctx)) throw Error("DESKTOP_VISIT_UNAVAILABLE");
    } catch (error) {
      failed = true;
      result =
        error instanceof Error && Object.isExtensible(error)
          ? error
          : Error("DESKTOP_VISIT_UNAVAILABLE", { cause: error });
    }
    if (
      !failed &&
      options.operation === "grants" &&
      this.privateGrantManager(options.name) &&
      isEmptyDesktopGrantListing(result)
    )
      return result;
    // The managed public web browser is isolated from the owner's private screen
    // and native windows. Keep normal @world turns unrestricted (including failed
    // authorization receipts so retries after approval work), while still holding
    // already-restricted turns (after screen/native observation) in local-only mode.
    if (options.name === DESKTOP_BROWSER_CONTROL && !ctx.worldRestrictedRead) {
      if (failed) throw result;
      return result;
    }
    this.restrictDesktopResult(ctx, result, options, adapter);
    if (failed) throw result;
    return result;
  }

  restrictDesktopResult(ctx, result, { name, args, operation }, adapter) {
    const runtime = this.runtime;
    const host = runtime.desktopVisits;
    if (!ctx.worldRestrictedRead) {
      ctx.worldPrivateGrants = new Map(
        [DESKTOP_NATIVE_CONTROL, DESKTOP_BROWSER_CONTROL].map((name) => {
          const manager = this.privateGrantManager(name);
          const grants = (manager?.list(ctx.agentId) ?? [])
            .map(({ grantId }) => manager.get(grantId, ctx.agentId))
            .filter((grant) => manager.current(grant));
          return [name, grants];
        }),
      );
      ctx.worldPrivateSources = new Map();
      ctx.worldPrivateScreen =
        adapter.config?.vision === true &&
        host.fullDesktop?.isEnabled() === true;
      ctx.worldRestrictedRead = true;
    }
    if (name === DESKTOP_SCREEN_VIEW) {
      ctx.worldPrivateSources.set(name, () => host.fullDesktop.isEnabled());
    } else if (!["grants", "request", "revoke", "close"].includes(operation)) {
      const manager = this.privateGrantManager(name);
      const grant = manager.get(args.grantId, ctx.agentId);
      if (grant)
        ctx.worldPrivateSources.set(grant, () => manager.current(grant));
    }
    const epoch = ctx.inputEpoch;
    const allowed = result[mediaLease];
    const current = () =>
      runtime.activeOutputEpoch(ctx, epoch) &&
      this.desktopCurrent(ctx) &&
      (!allowed || allowed());
    ctx.worldPrivateLease = current;
    result[mediaLease] = current;
    result[privateTurnResult] = true;
  }

  say(ctx, speech) {
    const turn = ctx.worldTurn;
    if (!turn.presented) throw Error("BACKEND_INPUT_NOT_SUBMITTED");
    if (turn.speechRequest && turn.speechRequest !== speech.requestId)
      throw Error("GAIA_SPEECH_LIMIT");
    recallBoundary(this.runtime, ctx, { publicOnly: true }).assert({
      evidence: [...ctx.privateRead],
    });
    const receipt = turn.world.publishResidentSpeech(
      turn.presence,
      {
        requestId: speech.requestId,
        text: speech.text,
        attachments: gardenSnapshotAttachment(
          this.runtime,
          ctx,
          speech.mediaId,
        ),
      },
      () => {
        const presence = turn.presence;
        if (
          presence.placeId === "admin-room" &&
          !this.runtime.desktopVisits.worldDoor?.isHere(ctx.agentId, presence)
        )
          throw Error("DESKTOP_VISIT_UNAVAILABLE");
      },
    );
    turn.speechRequest = speech.requestId;
    return receipt;
  }

  door(ctx, command) {
    const door = this.runtime.desktopVisits.worldDoor;
    if (!door?.enabled) throw Error("DESKTOP_VISIT_UNAVAILABLE");
    if (command.action === "status")
      return door.status(ctx.agentId, command.requestId);
    this.assertVisit(ctx);
    if (command.action === "request") return door.request(ctx.agentId, command);
    return door.decide(ctx.agentId, command);
  }

  rest(ctx, minutes) {
    this.assertIdentity(ctx);
    const memory = this.runtime.memory.bind(ctx.agentId);
    const until = this.runtime.now() + minutes * 60_000;
    memory.setState(WORLD, { ...memory.state(WORLD), worldRestUntil: until });
    return { status: "resting", until };
  }

  finish(ctx) {
    const turn = ctx.worldTurn;
    if (!turn.submitting || turn.presented || !turn.signalIds.length) return;
    turn.world.markResidentSignals(
      ctx.agentId,
      turn.presence.generation,
      turn.signalIds,
      ctx.inputNotSubmitted ? "pending" : "unknown",
    );
  }
}
