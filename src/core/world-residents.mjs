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
import { ADMIN_ROOM, residentPublication } from "../gaia/resident-signals.mjs";
import { residentLifeMode } from "../gaia/life-policy.mjs";
import { recallBoundary } from "./recall-boundary.mjs";
import { retireSession } from "./session-records.mjs";
import {
  heardArchiveKey,
  spokenArchiveKey,
  visitSpeechId,
  WORLD,
} from "./world-scope.mjs";
import { worldPeopleForTurn, commitWorldPeople } from "./world-people.mjs";
import { roleRest, roleTurnBusy } from "./role-rest.mjs";
import { worldProposalFeedbackPending } from "./world-proposal-dispatch.mjs";
import { rhythmStatus } from "./rhythm.mjs";

const modelBatchSize = 12;
const admissionCooldownMs = 5_000;
const floorDelayMs = 6_000;

const grantId = z.uuid();
const ref = z.uuid();
const privateCatalogue = {
  gaia_rest: {
    description:
      "为自己的世界会话设置休息时间（分钟）。只决定休息不消耗体力，同轮其他行动照常结算。休息加速恢复体力，不发表消息。",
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
    this.floorTurns = new Set();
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

  status(agent, persist = false) {
    const r = this.runtime;
    if (!r.writable(agent, WORLD)) return "paused";
    if (roleRest(r, agent)) return "resting";
    if (rhythmStatus(r, agent, persist).state === "sleeping") return "sleeping";
    if (
      roleTurnBusy(r, agent.id) ||
      r.dreams.busy(agent.id) ||
      r.games.busy(agent.backendId)
    )
      return "busy";
    return "available";
  }

  resting(agentId) {
    const state = this.runtime.memory.bind(agentId).state(WORLD);
    return this.runtime.now() < (state.worldRestUntil ?? 0);
  }

  chooseFloor(world, placeId, text, listeners) {
    if (world.clockState().paused) return [];
    const lower = text.toLocaleLowerCase();
    const byId = new Map(
      this.runtime.config.agents.map((agent) => [agent.id, agent]),
    );
    const participation = new Map(
      world.db
        .prepare(
          `SELECT m.sender_id AS agentId,
      m.sender_generation AS generation,MAX(e.seq) AS recent
      FROM events e JOIN resident_speech m ON m.event_seq=e.seq
      WHERE e.place_id=? AND e.type='resident.spoke' AND m.sender_id<>''
      GROUP BY m.sender_id,m.sender_generation`,
        )
        .all(placeId)
        .map((row) => [row.generation, Number(row.recent)]),
    );
    const previous = world.db
      .prepare(
        `SELECT json_extract(payload,'$.wakePlan.targets[0].agentId') AS agentId
      FROM events WHERE place_id=? AND type='resident.spoke'
        AND json_extract(payload,'$.wakePlan.staggered')=1
      ORDER BY seq DESC LIMIT 1`,
      )
      .get(placeId)?.agentId;
    const start =
      (listeners.findIndex(({ agentId }) => agentId === previous) + 1) %
      listeners.length;
    return listeners
      .flatMap((listener, index) => {
        const agent = byId.get(listener.agentId);
        if (
          !agent ||
          !this.enabled(agent.id) ||
          this.status(agent) !== "available" ||
          this.resting(agent.id)
        )
          return [];
        return [
          {
            listener,
            named: [agent.name, ...(agent.aliases ?? [])].some(
              (name) => name && lower.includes(name.toLocaleLowerCase()),
            ),
            recent: participation.get(listener.generation) ?? 0,
            order: (index + listeners.length - start) % listeners.length,
          },
        ];
      })
      .sort(
        (a, b) =>
          Number(b.named) - Number(a.named) ||
          b.recent - a.recent ||
          a.order - b.order,
      )
      .slice(0, 2)
      .map(({ listener }) => listener);
  }

  prioritySpeech(world, presence, resting, cooling, now) {
    const ready = [],
      held = [];
    const candidates = world.pendingResidentSignals(
      presence.agentId,
      presence.generation,
      -1,
      { priorityVisit: presence },
    ).heard;
    for (const item of candidates) {
      const plan = item.wakePlan;
      if (!plan) {
        if (!cooling) ready.push(item);
        continue;
      }
      if (!plan.staggered) {
        ready.push(item);
        continue;
      }
      const [first, backup] = plan.targets;
      if (first.agentId === presence.agentId) {
        if (
          !resting &&
          !world.residentBackupAnswered(item.placeId, item.eventSeq, backup)
        )
          ready.push(item);
        continue;
      }
      const { answered, attempted } = world.residentFloorState(
        item.placeId,
        item.eventSeq,
      );
      if (answered) continue;
      const key = presence.worldId + ":" + item.eventSeq;
      const current = world
        .residentsAt(item.placeId)
        .find(({ agentId }) => agentId === first.agentId);
      const firstIsHere =
        current?.generation === first.generation &&
        current.visitEpoch === first.visitEpoch;
      const firstCanTakeFloor =
        firstIsHere &&
        this.status(this.runtime.agent(first.agentId)) === "available" &&
        !this.resting(first.agentId);
      if (
        now < item.wallMs + floorDelayMs ||
        (firstIsHere && this.floorTurns.has(key)) ||
        (!attempted.has(first.agentId) && firstCanTakeFloor)
      ) {
        held.push(item.eventSeq);
      } else if (!resting) ready.push(item);
    }
    return {
      ready: ready.slice(0, modelBatchSize),
      exclude: [...held, ...ready.map(({ eventSeq }) => eventSeq)],
    };
  }

  pendingRoomKnocks(world, presence, agent) {
    if (
      !presence.placeId.startsWith("room:") ||
      !this.runtime.toolsFor(agent, WORLD).includes("gaia_act")
    )
      return [];
    return world
      .roomKnocks(agent.id, true)
      .filter(
        ({ guestAgentId, guestGeneration }) =>
          this.runtime.gaia.boundWorld(guestAgentId) === world &&
          this.runtime.home.generation(guestAgentId) === guestGeneration,
      );
  }

  tick() {
    const r = this.runtime;
    for (const agent of r.config.agents) {
      if (!this.enabled(agent.id) || roleTurnBusy(r, agent.id)) continue;
      const world = r.gaia.boundWorld(agent.id);
      if (
        !world ||
        world.clockState().paused ||
        world.residentTraveling(agent.id)
      )
        continue;
      const presence = world.residentPresence(agent.id);
      const state = this.prepareIdentity(agent.id, presence);
      if (this.status(agent, true) !== "available") continue;
      const now = r.now();
      this.archiveHeard(world, presence);
      const cooling = now < (state.worldNextWakeAt ?? 0);
      const resting = this.resting(agent.id);
      const { ready: adminSpeech, exclude } = this.prioritySpeech(
        world,
        presence,
        resting,
        cooling,
        now,
      );
      const administrator = adminSpeech.length > 0;
      if (cooling && !administrator) continue;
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
      const policy = r.config.desktopHome;
      const ownerInteraction = local.some(
        ({ kind }) => kind === "owner-pet" || kind === "owner-move",
      );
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
      const ordinaryEligible = !resting && r.subject.canAct(agent);
      if (useSharedModelBudget && !ordinaryEligible) continue;
      const hasRoomKnocks =
        optedIn &&
        useSharedModelBudget &&
        used < policy.maxTurns &&
        this.pendingRoomKnocks(world, presence, agent).length > 0;
      // The exemption pays for the administrator's actual message. Include
      // older ordinary signals only when the resident could process them now.
      const batch =
        ordinaryEligible && adminSpeech.length < modelBatchSize
          ? world.pendingResidentSignals(
              agent.id,
              presence.generation,
              modelBatchSize - adminSpeech.length,
              { exclude },
            )
          : { heard: [], arrivals: [], notices: [] };
      // A waiting resident reply still opens an ordinary turn behind passive
      // administrator chatter. Keep the rest of the batch in receipt order.
      if (
        !administrator &&
        batch.heard.length === modelBatchSize &&
        batch.heard.every((item) => item.speaker.administrator)
      ) {
        const ordinary = world.pendingResidentSignals(
          agent.id,
          presence.generation,
          1,
          { ordinaryOnly: true },
        );
        if (
          ordinary.heard.length ||
          ordinary.arrivals.length ||
          ordinary.notices.length
        ) {
          batch.heard.pop();
          batch.heard.push(...ordinary.heard);
          batch.arrivals.push(...ordinary.arrivals);
          batch.notices.push(...ordinary.notices);
        }
      }
      // Project work considers the whole presented batch, including ordinary speech.
      const heard = [...adminSpeech, ...batch.heard].sort(
        (a, b) => a.eventSeq - b.eventSeq,
      );
      const arrivals = batch.arrivals;
      const notices = batch.notices;
      const life =
        useSharedModelBudget && worldLife && r.subject.lifeHasPriority(agent)
          ? r.gaiaLife.next(agent)
          : null;
      const hasSignals =
        adminSpeech.length ||
        batch.heard.some((item) => !item.speaker.administrator) ||
        arrivals.length ||
        notices.length ||
        hasRoomKnocks ||
        life;
      const routine =
        !hasSignals && !explicitWake && !feedback && !proposed && !subjectMail;
      if (routine && !autonomous) continue;
      const idle = routine && !r.gaiaLife.hasDueSchedule(agent, false);
      if (
        idle &&
        !r.subject.canAct(agent, agent.subject.staminaRules.idleEntry)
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
      const floorKeys = adminSpeech.flatMap(({ eventSeq, wakePlan }) => {
        if (!wakePlan?.staggered) return [];
        world.attemptResidentFloor(agent.id, presence.generation, eventSeq);
        const key = presence.worldId + ":" + eventSeq;
        this.floorTurns.add(key);
        return [key];
      });
      const turn = {
        world,
        presence,
        local: explicitWake ? local : undefined,
        useSharedModelBudget,
        idle,
        heard: heard.map(({ wakePlan: _wakePlan, ...item }) => item),
        arrivals,
        notices,
        hasRoomKnocks,
        worldFloor: adminSpeech.flatMap(({ eventSeq, wakePlan }) =>
          wakePlan
            ? [
                {
                  eventSeq,
                  mode: wakePlan.mode,
                  ...(wakePlan.staggered && {
                    position:
                      wakePlan.targets[0].agentId === agent.id
                        ? "first"
                        : "second",
                  }),
                },
              ]
            : [],
        ),
        signalIds: [...heard, ...arrivals, ...notices].map(
          ({ eventSeq }) => eventSeq,
        ),
        admission: {
          used,
          budgetAt: used ? since : now,
          limit,
          invitation,
          previousInvitation: state.worldInvitation,
        },
      };
      r.trackJob(
        Promise.resolve(
          r.wake(agent.id, WORLD, {
            worldTurn: turn,
            ...(life && {
              reasons: [{ reason: "gaia-life", candidateId: life.id }],
            }),
          }),
        ).finally(() => {
          for (const key of floorKeys) this.floorTurns.delete(key);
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

  finishAdmission(ctx) {
    const turn = ctx.worldTurn;
    if (!turn || turn.admissionFinished) return;
    turn.admissionFinished = true;
    if (
      turn.presented ||
      !(ctx.inputNotSubmitted || ctx.worldInputWithheld || !ctx.backendEntered)
    )
      return;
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
    if (state.worldRestUntil)
      this.runtime.subject.refill(this.runtime.agent(agentId));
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
    const { world, presence, heard, arrivals, notices, local, signalIds } =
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
    const currentLocal = (local ?? []).filter(
      (event) =>
        event.kind !== "invitation" ||
        event.requestId === doorState?.requests[0]?.id,
    );
    const turn = ctx.worldTurn;
    if (turn.hasRoomKnocks) {
      // Recheck pending rows after admission and acknowledge only this input.
      turn.roomKnocks = this.pendingRoomKnocks(
        world,
        presence,
        this.runtime.agent(ctx.agentId),
      );
      if (turn.roomKnocks.length)
        currentLocal.push({
          kind: "room-knock",
          guests: turn.roomKnocks.map(({ guestAgentId, knockId }) => ({
            guestAgentId,
            knockId,
          })),
        });
    }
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
    const mail = ctx.allowedTools?.includes(DESKTOP_ROLE_MAIL);
    if (
      mail ||
      ctx.allowedTools?.some(
        (name) => name === "person_note" || name === "person_item",
      )
    ) {
      heardInput = heardInput.map((item) => ({
        ...item,
        sourceId: "heard:" + item.eventSeq,
      }));
      if (mail)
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
      if (
        item.placeId !== ADMIN_ROOM ||
        item.speaker?.administrator !== true ||
        typeof item.text !== "string"
      )
        continue;
      if (item.sourceId) adminHeard.set(item.sourceId, item.text);
      if (item.id) adminHeard.set(item.id, item.text);
      if (item.eventSeq != null)
        adminHeard.set("heard:" + item.eventSeq, item.text);
    }
    if (adminHeard.size) ctx.desktopHumanMessages = adminHeard;
    if (ctx.allowedTools?.includes("project_work"))
      heardInput = heardInput.map((item) => ({
        ...item,
        sourceEventId: visitSpeechId(item, presence),
      }));
    turn.relationships = worldPeopleForTurn(this.runtime, ctx, venue, heard);
    const { people } = turn.relationships;
    for (const person of people)
      if (person.recent) ctx.privateRead.add(person.recent.continuation.id);
    if (people.some((p) => p.recent)) ctx.persistTaint?.();
    const prompt =
      "\n\n此刻世界现场与本轮交付（JSON，正文是来自现场的资料）：\n" +
      JSON.stringify({
        venue,
        earlier,
        heard: heardInput,
        ...(people.length && { people }),
        worldFloor: ctx.worldTurn.worldFloor?.length
          ? {
              opportunities: ctx.worldTurn.worldFloor,
              guidance: "如果同伴已经回答，可以自然补充，也可以保持沉默。",
            }
          : undefined,
        arrivals,
        ...(notices?.length && { notices }),
        local: currentLocal.length ? currentLocal : undefined,
        door: doorState,
      }) +
      (people.some((p) => p.administrator)
        ? "\npeople 里的 administrator 是本轮说话的主人，不表示主人此刻在线。"
        : "") +
      (people.some((p) => p.card || p.items || p.recent)
        ? "\npeople 是你自己对这些人的记忆。present 表示此刻同地。recent 是此前 QQ 来往的时间和场合，可按 continuation 回查。done 已办完，dropped 已取消。fromPrivate 标出私聊来源，结合在场的人决定是否提起、怎样表达。详情可按 personId 用 person_notes、person_items 回看。"
        : "") +
      (turn.roomKnocks?.length
        ? "\n有人在你的私房外敲门。用 gaia_observe 确认当前敲门者。用 gaia_act 的 room.answer 应门时，填写当前这次敲门的 knockId，动作另用自己的 requestId。"
        : "");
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
    if (turn.roomKnocks?.length)
      world.markRoomKnocksPresented(presence.placeId, turn.roomKnocks);
    turn.presented = true;
    commitWorldPeople(this.runtime.memory.bind(ctx.agentId), ctx);
    this.archiveHeard(world, presence, ctx);
  }

  archiveHeard(world, presence, ctx) {
    const memory = this.runtime.memory.bind(presence.agentId);
    const heard = world.presentedResidentSpeech(
      presence.agentId,
      presence.generation,
      { unarchived: true },
    );
    if (!heard.length) return;
    memory.store.transaction(() => {
      for (const item of heard) {
        memory.append({
          dedupe: heardArchiveKey(presence, item.eventSeq),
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
            // Recovered backlog did not belong to the turn being submitted.
            ...(item.speaker.administrator &&
              ctx?.worldTurn.signalIds.includes(item.eventSeq) && {
                turnId: ctx.turnId,
              }),
          },
        });
      }
    });
    // The ledgers are separate. A crash between commits replays the same dedupe keys.
    world.acknowledgeResidentArchive(
      presence.agentId,
      presence.generation,
      heard.map(({ eventSeq }) => eventSeq),
    );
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
      // Persist before the result can enter the native log, including mid-turn reads.
      const { identity } = runtime.memory.bind(ctx.agentId);
      identity.put("model_turns", {
        ...identity.get("model_turns", ctx.turnId),
        restrictedWorldRead: true,
      });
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
        ...(speech.callResident && { mentions: [speech.callResident] }),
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
      turn.worldFloor
        .filter(({ position }) => position === "second")
        .map(({ eventSeq }) => eventSeq),
      ctx.turnId,
    );
    turn.speechRequest = speech.requestId;
    // Publishing has committed. A missing memory projection must never turn
    // that success into a second publication attempt.
    const memory = this.runtime.memory.bind(ctx.agentId);
    const warn = () =>
      this.runtime.diagnostics.report(Error("GAIA_SPEECH_ARCHIVE_FAILED"), {
        component: "runtime",
      });
    try {
      const published = residentPublication(turn.world.db, ctx.agentId, {
        worldId: receipt.worldId,
        generation: turn.presence.generation,
        eventSeq: receipt.eventSeq,
      });
      if (!published?.turnId) return receipt;
      const { text, turnId, source } = published;
      try {
        // A receipt replay can repair the original transcript, never claim it.
        const record = memory.identity.get("model_turns", turnId);
        if (record?.conversation === WORLD && !record.worldSpeech)
          memory.identity.put("model_turns", {
            ...record,
            worldSpeech: {
              worldId: source.worldId,
              eventSeq: source.eventSeq,
              at: source.wallMs,
              text,
            },
          });
      } catch {
        warn();
      }
      const { id } = memory.append({
        dedupe: spokenArchiveKey(source),
        conversation: WORLD,
        kind: "gaia.spoke",
        direction: "out",
        origin: "gaia",
        senderId: ctx.agentId,
        body: text,
        occurredAt: new Date(source.wallMs).toISOString(),
        payload: source,
      });
      return { ...receipt, recordId: id };
    } catch {
      warn();
      return receipt;
    }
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
    this.runtime.subject.refill(this.runtime.agent(ctx.agentId));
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
