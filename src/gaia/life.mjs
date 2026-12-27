// @ts-check
import { commissions } from "./commissions.mjs";
import { canFollow, followNotice } from "./follows.mjs";
import { templatesFor } from "./forge.mjs";
import { residentExhibitionTodos } from "./exhibitions.mjs";
import { duePlans, planProgress } from "./plans.mjs";
import { appointments } from "./appointments.mjs";
import {
  actor,
  deferDraft,
  deferredVersions,
  state as worldState,
} from "./society-state.mjs";
import { GAIA_INTENTION } from "../tools/names.mjs";
import { residentLifeMode } from "./life-policy.mjs";
import { societyFact } from "../memory/world-experience.mjs";
import { randomUUID } from "node:crypto";
import { outstandingPostcard, postcardEvent } from "./astral-post.mjs";
import {
  matchingWorldIntentions,
  activeWorldPlans,
} from "../memory/world-intentions.mjs";

const STORE = "@gaia-life";
const PAGE = 48;
const MAX_PENDING = 8;
const MAX_TERMINAL = 32;
const WINDOW = 10 * 60_000;
const ACK_WINDOW = 24 * 60 * 60_000;
const MIN_GAP = 30_000;
const MAX_ATTEMPTS = 3;
const visibilityDenials = new Set([
  "GAIA_TARGET_UNAVAILABLE",
  "GAIA_AVATAR_UNBOUND",
  "AUDIENCE_DENIED",
]);

const activityTypes = new Set([
  "activity.completed",
  "activity.interrupted",
  "activity.canceled",
]);
const plantTypes = new Set([
  "plant.grew",
  "plant.growth-blocked",
  "ecology.plant.grew",
  "ecology.plant.growth-blocked",
]);
const adoptedPotLegacyTypes = new Map([
  ["ecology.plant.grew", "plant.grew"],
  ["ecology.plant.growth-blocked", "plant.growth-blocked"],
]);
const quietPlantTypes = new Set(["plant.moisture-set"]);
const gardenTypes = new Set([
  "mature",
  "withered",
  "discovery",
  "event",
  "followup",
]);
const quietGardenTypes = new Set(["harvest", "water", "planted"]);

const societyTypes = new Set([
  "society.activity.invited",
  "society.activity.completed",
  "society.item.delivered",
  "society.item.offered",
  "society.item.accepted",
  "society.item.declined",
  "society.proposal.adopted",
  "society.proposal.rejected",
  "society.proposal.conflicted",
]);

// Ordinary and opt-in events go through the same audience and location
// checks. Society history can also carry events from installed packs.
export function lifeConditions() {
  return [
    ...[...plantTypes, ...quietPlantTypes].map((eventType) => ({
      eventType,
      scope: "local-visible",
      target: "plant",
    })),
    ...[...activityTypes].map((eventType) => ({
      eventType,
      scope: "local",
      target: "own-avatar",
    })),
    ...[...gardenTypes, ...quietGardenTypes].map((eventType) => ({
      eventType,
      scope: "garden",
      target: "visible-plant-or-event",
    })),
    ...[...societyTypes, "creation.item.grew", "creation.item.bloomed"].map(
      (eventType) => ({
        eventType,
        scope: "visible-history",
        target: "event-target",
      }),
    ),
  ];
}

const prompts = {
  society:
    "社区出现一项相关变化。你可以自行查看获准的社区历史、继续计划或选择休息。",
  activity: "你的世界活动有了结算。可以查看世界、继续计划或选择休息。",
  local: "附近的世界有了变化。可以观察当前地点、继续计划或选择休息。",
  intent: "你的一项世界意愿遇到了相关变化。可以重读意愿并自行选择下一步。",
};

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {ReturnType<import("../memory/store.mjs").MemoryStore["bind"]>} Memory */
/** @typedef {{id:string}} Agent */
/** @typedef {{world:{db:Db,clockState:()=>{logicalMs:number}},worldId:string,generation:string,memory:Memory}} Scope */
/** @typedef {{place:{id:string},avatar:{id:string},entities: {id:string,kind?:string}[]}} View */
/** @typedef {{source:"world"|"garden",seq:number,type:string,rootSeq?:number}} Ref */
/** @typedef {{seq:number,type:string,atMs?:number,entityId?:string|null,placeId?:string|null,causeSeq?:number|null,requestId?:string|null,payload?:string|null,plants?:string,clock?:number|null,actorId?:string|null,rootSeq?:number,journalType?:string,relation?:"public"|"participant"}} Source */
/** @typedef {{key:string,priority:number,prompt:keyof typeof prompts,intentIds:string[]}} Relevance */
/** @typedef {{id:string,key:string,source:Ref,priority:number,readyAt:number,expiresAt:number,attempts:number,status:"pending"|"reserved"|"unknown"|"presented",intentIds?:string[],turnId?:string,settledAt?:number}} Candidate */
/** @typedef {{worldId:string,generation:string,worldSeq:number,gardenSeq:number,epoch:string,nextAt:number,queue:Candidate[]}} Queue */

const worldRows =
  "SELECT seq,type,at_ms AS atMs,entity_id AS entityId,place_id AS placeId,cause_seq AS causeSeq,request_id AS requestId,payload FROM events";
const gardenRows =
  "SELECT id AS seq,type,plants,clock,CASE WHEN actor_kind='agent' THEN actor_id END AS actorId FROM history_garden_facts";

/** @param {Db} db @param {"world"|"garden"} source */
function head(db, source) {
  return Number(
    db
      .prepare(
        source === "world"
          ? "SELECT coalesce(max(seq),0) AS seq FROM events"
          : "SELECT coalesce((SELECT last_id FROM history_garden_cut WHERE id=1),0) AS seq",
      )
      .get()?.seq,
  );
}

/** @param {Db} db @param {number} after */
function gardenPage(db, after) {
  return /** @type {Source[]} */ (
    db
      .prepare(
        gardenRows +
          " WHERE id>? AND id<=(SELECT last_id FROM history_garden_cut WHERE id=1) AND event_seq IS NULL ORDER BY id LIMIT ?",
      )
      .all(after, PAGE)
  );
}

/** @param {Scope} scope @param {Ref} ref */
function sourceFact(scope, ref) {
  if (ref.source === "world" && ref.type === "garden.fact") {
    const fact = scope.world.db
      .prepare(gardenRows + " WHERE event_seq=? AND type<>'private_gift'")
      .get(ref.seq);
    return (
      fact &&
      /** @type {Source} */ ({
        ...fact,
        seq: ref.seq,
        type: ref.type,
        journalType: String(fact.type),
      })
    );
  }
  const row =
    ref.source === "world"
      ? scope.world.db.prepare(worldRows + " WHERE seq=?").get(ref.seq)
      : scope.world.db
          .prepare(gardenRows + " WHERE id=? AND type<>'private_gift'")
          .get(ref.seq);
  return row?.type === ref.type ? /** @type {Source} */ (row) : undefined;
}

/** @param {Candidate} item @param {number} now */
function isPending(item, now) {
  return item.status === "pending" && item.expiresAt > now;
}

/** @param {Queue} state @param {number} now */
function trim(state, now) {
  const waiting = state.queue.filter((item) => isPending(item, now));
  waiting.sort((a, b) => b.priority - a.priority || a.readyAt - b.readyAt);
  const reserved = state.queue.filter(({ status }) => status === "reserved");
  const settled = state.queue.filter(
    (item) =>
      (item.status === "unknown" || item.status === "presented") &&
      (item.settledAt ?? 0) > now - ACK_WINDOW,
  );
  state.queue = [
    ...waiting.slice(0, MAX_PENDING),
    ...reserved,
    ...settled.slice(-MAX_TERMINAL),
  ];
}

/** @param {Queue} state @param {Ref} source @param {Relevance} relevance @param {number} now */
function enqueue(state, source, relevance, now) {
  if (
    source.rootSeq !== undefined &&
    state.queue.some(
      (item) =>
        item.key === relevance.key &&
        (item.status === "reserved" ||
          (item.settledAt ?? 0) > now - ACK_WINDOW),
    )
  )
    return;
  const prior = state.queue.find(
    (item) => item.expiresAt > now && item.key === relevance.key,
  );
  if (prior) {
    if (prior.status === "pending" && relevance.priority >= prior.priority) {
      prior.source = source;
      prior.priority = relevance.priority;
    }
    return;
  }
  state.queue.push({
    id: randomUUID(),
    key: relevance.key,
    source,
    priority: relevance.priority,
    readyAt: now,
    expiresAt: now + WINDOW,
    attempts: 0,
    status: "pending",
  });
}

export class GaiaLife {
  #lastShare = new Map();
  #epoch = randomUUID();

  /**
   * Future public or participant facts can supply a reviewable audience
   * predicate. The same predicate is applied before both queue and delivery.
   * @param {any} runtime
   * @param {{eventAudience?:(agent:Agent,view:View,event:Source)=>boolean}} [options]
   */
  constructor(runtime, { eventAudience } = {}) {
    this.runtime = runtime;
    this.eventAudience = eventAudience;
  }

  /** @param {Agent} agent @returns {Scope|undefined} */
  #scope(agent, admitted = false) {
    const r = this.runtime;
    if (r.closed || (!admitted && !residentLifeMode(r.config.gaia, agent.id)))
      return undefined;
    const world = r.gaia.boundWorld(agent.id);
    if (!world) return undefined;
    const status = world.db.prepare("SELECT id,paused FROM world").get();
    if (!status || status.paused || typeof status.id !== "string")
      return undefined;
    return {
      world,
      worldId: status.id,
      generation: r.home.generation(agent.id),
      memory: r.memory.bind(agent.id),
    };
  }

  // A calendar can qualify an existing opportunity, never schedule a new one.
  /** @param {Agent & {tools:string[]}} agent @param {boolean} subject */
  hasDueSchedule(agent, subject) {
    const scope = this.#scope(agent);
    if (!scope) return false;
    const { world, memory, worldId } = scope;
    const clock = worldState(world);
    const { db, now } = clock;
    if (
      subject &&
      agent.tools.includes(GAIA_INTENTION) &&
      duePlans(
        activeWorldPlans(memory, worldId),
        db,
        now,
        memory.state("@subject").planNotices,
      ).length
    )
      return true;
    const me = actor(db, agent.id);
    if (!me) return false;
    const ctx = {
      ...clock,
      actor: me,
      eligible: new Set(
        /** @type {string[]} */ (this.runtime.config.gaia.avatarRoles),
      ),
    };
    return appointments(ctx, { untilMs: now + 1 }).some(
      ({ confirmed, presence }) =>
        confirmed && confirmed.fromMs <= now && presence !== "together",
    );
  }

  // Plans and durable mail only piggyback on an already
  // admitted turn, after sleep and stamina checks, without starting a wake.
  /** @param {any} ctx */
  personalOpening(ctx) {
    // A backend can rebuild the input after a source or an admission changed.
    if (ctx.followNotice) ctx.followNotice.included = false;
    if (
      !ctx.turnId ||
      (ctx.conversation !== "@subject" &&
        (ctx.conversation !== "@world" ||
          !ctx.worldTurn?.useSharedModelBudget)) ||
      ctx.intentOnly ||
      ctx.scheduleRunId
    )
      return "";
    const r = this.runtime;
    const agent = r.agent(ctx.agentId);
    if (
      (!agent.tools.includes(GAIA_INTENTION) &&
        !agent.tools.includes("gaia_act")) ||
      r.worldResidents.resting(agent.id)
    )
      return "";
    const scope = this.#scope(agent, true);
    if (!scope) return "";
    const { memory, worldId, world } = scope;
    const plans = agent.tools.includes(GAIA_INTENTION)
      ? activeWorldPlans(memory, worldId)
      : [];
    const state = memory.state("@subject");
    if (!state.stamina?.pending && !r.subject.canAct(agent)) return "";

    const now = world.clockState().logicalMs;
    const me =
      r.subject.canReadExhibitionTodos(agent, ctx) && actor(world.db, agent.id);
    const deferred = me ? deferredVersions(world.db, me.avatar) : undefined;
    const requests = me
      ? commissions({
          db: world.db,
          worldId,
          now,
          paused: false,
          actor: me,
          deferred,
          eligible: new Set(
            r.config.gaia.avatarRoles.filter(
              (/** @type {string} */ id) => r.gaia.boundWorld(id) === world,
            ),
          ),
        })
          .filter((c) => c.pending && !c.deferred)
          .slice(0, 3)
      : [];
    const todos = me
      ? residentExhibitionTodos(world.db, me.avatar, now, r, deferred).slice(
          0,
          3 - requests.length,
        )
      : [];
    const share =
      me &&
      todos.length + requests.length < 3 &&
      templatesFor(world.db, me.avatar).find(
        (t) => t.visibility === "shared" && t.authorAvatarId !== me.avatar,
      );
    let hint = "";
    if (share && me && share.seq > (this.#lastShare.get(me.avatar) ?? 0)) {
      this.#lastShare.set(me.avatar, share.seq);
      hint =
        "\n\n" +
        share.authorName +
        " 分享了「" +
        share.name +
        "」的做法。有空想试着做一件时随时能用，先放着也没关系。";
    }
    const follows = state.worldFollows?.length && canFollow(r, ctx);
    const personal =
      (plans.length || follows) &&
      r.subject.lifeHasPriority(agent, ctx, { persistRhythm: false });
    const postcard =
      personal &&
      plans.length &&
      !ctx.followNotice &&
      this.#offerPostcard(ctx, scope, state, plans, now);
    const notice =
      personal && follows && !postcard && !ctx.postcardNotice
        ? followNotice(r, ctx)
        : undefined;
    // Pending inspections and finished orders are disjoint. A transfer can
    // still be on the same show's agenda when a piece goes on display.
    const sameShow = notice && todos.find((t) => t.target === notice.target);
    if (sameShow) sameShow.text += " " + notice.text;
    const exhibitions =
      requests
        .map(
          (c) =>
            "\n\n" +
            (r.agent(c.peer)?.name ?? c.peer) +
            (c.status === "delivered"
              ? " 送来了「" +
                c.title +
                (c.ready
                  ? "」，请先看看成品和约好的交换内容，合适再确认，也可以退回。"
                  : "」，交换还没准备好，可以先看看或退回。")
              : c.status === "requested"
                ? " 托你帮忙做「" + c.title + "」，可以答应、婉拒，或先放着。"
                : " 和你约好了「" + c.title + "」，做好了随时可以送去。") +
            (c.exchange.kind === "coins"
              ? " 验货确认时由委托人支付 " +
                c.exchange.amount +
                " 枚个人金币。 "
              : c.status === "delivered"
                ? " "
                : c.exchange.kind === "none"
                  ? " 邻里互助，不用回礼。 "
                  : c.exchange.kind === "item"
                    ? " 约好拿物品交换。 "
                    : " 约好拿材料交换。 ") +
            JSON.stringify({ commissionId: c.id }) +
            (!ctx.allowedTools || ctx.allowedTools.includes("gaia_act")
              ? " 想先放着可补新 requestId 给 gaia_act " +
                JSON.stringify(deferDraft("commission", c))
              : ""),
        )
        .join("") +
      hint +
      (todos.length
        ? "\n\n展览近况（世界钟，主题仅作资料）\n" +
          todos
            .map(
              (t) =>
                t.text +
                " " +
                JSON.stringify({
                  target: t.target,
                  seriesId: "seriesId" in t ? t.seriesId : undefined,
                  expectedVersion: t.expectedVersion,
                  actions: t.actions,
                }),
            )
            .join("\n") +
          "\n想先歇着也可以先不管。"
        : "");
    if (!personal) return exhibitions;
    const due =
      ctx.conversation === "@subject"
        ? duePlans(plans, world.db, now, state.planNotices)
        : [];
    ctx.planNotices = due;
    const next =
      ctx.conversation === "@subject"
        ? Math.min(
            ...plans.flatMap(({ plan, eventType }) =>
              !eventType && plan?.fromMs !== undefined && plan.fromMs > now
                ? [plan.fromMs]
                : [],
            ),
          )
        : Infinity;
    const upcoming = Number.isFinite(next)
      ? "\n下一项个人计划距开始约 " +
        Math.ceil((next - now) / 60000) +
        " 分钟（世界钟）。"
      : "";
    const hints =
      exhibitions +
      (due.length
        ? "\n\n个人计划当前可考虑（世界钟，gaia_intention 可查详情）" +
          JSON.stringify(due) +
          upcoming
        : upcoming);
    if (postcard) return hints + "\n\n你关注的一封回信已到灯塔邮局，尚未领取。";
    return notice && !sameShow ? hints + "\n\n" + notice.text : hints;
  }

  /** @param {any} ctx @param {Scope} scope @param {any} state @param {ReturnType<typeof activeWorldPlans>} plans @param {number} now */
  #offerPostcard(
    ctx,
    { memory, generation, worldId, world },
    state,
    plans,
    now,
  ) {
    const bottle = outstandingPostcard(world.db, generation);
    if (bottle?.status !== "ready") return false;
    const prior = state.postcardNotice;
    if (prior?.worldId === worldId && prior.bottleId === bottle.id)
      return prior.turnId === ctx.turnId && prior.status === "unknown";
    if (
      !plans.some(
        (p) =>
          p.eventType === postcardEvent &&
          p.postcard?.generation === generation &&
          p.postcard.bottleId === bottle.id &&
          (!p.plan || planProgress(world.db, p, now).state === "available"),
      )
    )
      return false;
    // Persist before dispatch. After a crash an unacknowledged submission
    // stays unknown, while a proven preflight failure can release the slot.
    state.postcardNotice = {
      worldId,
      bottleId: bottle.id,
      turnId: ctx.turnId,
      status: "unknown",
    };
    memory.setState("@subject", state);
    ctx.postcardNotice = true;
    return true;
  }

  /** @param {any} ctx @param {"presented"|"not-submitted"} result */
  settlePostcard(ctx, result) {
    const memory = this.runtime.memory.bind(ctx.agentId);
    const state = memory.state("@subject");
    if (
      state.postcardNotice?.turnId !== ctx.turnId ||
      state.postcardNotice.status !== "unknown"
    )
      return;
    if (result === "presented") state.postcardNotice.status = result;
    else delete state.postcardNotice;
    memory.setState("@subject", state);
  }

  /** @param {Agent} agent @returns {View} */
  #view(agent) {
    return this.runtime.gaia.observeFor(agent.id);
  }

  /** @param {Scope} scope @param {Agent} agent @param {View} view @param {Ref["source"]} source @param {Source} event @returns {Relevance|undefined} */
  #relevance(scope, agent, view, source, event) {
    const type = event.journalType ?? event.type;
    if (event.journalType) source = "garden";
    let own,
      ordinary,
      entityId = event.entityId ?? null,
      activityId;
    const society = source === "world" && event.relation !== undefined;
    if (society) {
      own = event.relation === "participant";
      ordinary = societyTypes.has(type);
    } else if (source === "world") {
      const activity = activityTypes.has(type);
      const visible = view.entities.some(({ id }) => id === entityId);
      own = activity && entityId === view.avatar.id;
      const local = event.placeId === view.place.id && (own || visible);
      const extension = this.eventAudience?.(agent, view, event) === true;
      if (!local && !extension) return undefined;
      if (
        !activity &&
        !plantTypes.has(type) &&
        !quietPlantTypes.has(type) &&
        !extension
      )
        return undefined;
      if (activity && !own && !extension) return undefined;
      ordinary = own || plantTypes.has(type) || extension;
      if (activity && event.payload) {
        const value = JSON.parse(event.payload)?.activityId;
        if (typeof value === "string") activityId = value;
      }
    } else {
      if (
        view.place.id !== "garden" ||
        event.clock == null ||
        (!gardenTypes.has(type) && !quietGardenTypes.has(type))
      )
        return undefined;
      const plants = /** @type {{plantId?:string}[]} */ (
        JSON.parse(event.plants ?? "[]")
      );
      const visible = plants
        .map(({ plantId }) => "garden-plant:" + plantId)
        .find((id) => view.entities.some((item) => item.id === id));
      if (plants.length && !visible) return undefined;
      entityId = visible ?? null;
      own = event.actorId === agent.id;
      ordinary = gardenTypes.has(type) || own;
    }
    // Only the adopted Genesis entity continues the old condition. Keep the
    // actual ecology event type and sequence in the opportunity's evidence.
    const legacyEventType =
      source === "world" &&
      !society &&
      entityId === "plant" &&
      view.entities.some(
        ({ id, kind }) => id === entityId && kind === "potted-plant",
      )
        ? adoptedPotLegacyTypes.get(type)
        : undefined;
    const intentIds = matchingWorldIntentions(scope.memory, scope.worldId, {
      type,
      legacyEventType,
      entityId,
      requestId: event.requestId,
      activityId,
    })
      .filter(
        (item) =>
          !item.plan ||
          ((item.plan.fromMs === undefined ||
            (event.atMs ?? event.clock ?? -1) >= item.plan.fromMs) &&
            planProgress(
              scope.world.db,
              item,
              scope.world.clockState().logicalMs,
            ).state === "available"),
      )
      .map(({ id }) => id);
    if (!ordinary && !intentIds.length) return undefined;
    return {
      key: society
        ? `society:${event.rootSeq}:${type}`
        : source +
          ":" +
          (activityId ??
            (activityTypes.has(type) ? event.causeSeq : entityId) ??
            type),
      priority: (intentIds.length ? 20 : 0) + (own ? 10 : 1),
      prompt: intentIds.length
        ? "intent"
        : society
          ? "society"
          : own && source === "world"
            ? "activity"
            : "local",
      intentIds,
    };
  }

  /** @param {Scope} scope @returns {Queue|undefined} */
  #state(scope) {
    const state = /** @type {Queue} */ (scope.memory.state(STORE));
    return state.worldId === scope.worldId &&
      state.generation === scope.generation
      ? state
      : undefined;
  }

  /** @param {Scope} scope @param {Agent} agent @param {Candidate} item */
  #valid(scope, agent, item) {
    const state = this.#state(scope);
    if (
      !state ||
      state.worldSeq > head(scope.world.db, "world") ||
      state.gardenSeq > head(scope.world.db, "garden")
    )
      return undefined;
    try {
      let event;
      if (item.source.rootSeq !== undefined) {
        const { events } = this.runtime.gaia.societyEventsFor(
          agent.id,
          item.source.seq - 1,
          1,
        );
        event = societyFact(events[0]);
        if (
          event?.seq !== item.source.seq ||
          event.rootSeq !== item.source.rootSeq ||
          event.type !== item.source.type
        )
          return undefined;
      } else if (item.source.source === "world") {
        const { events } = this.runtime.gaia.visibleEventsFor(
          agent.id,
          item.source.seq - 1,
          1,
        );
        if (events[0]?.seq !== item.source.seq) return undefined;
      }
      event ??= sourceFact(scope, item.source);
      if (!event) return undefined;
      return this.#relevance(
        scope,
        agent,
        this.#view(agent),
        item.source.source,
        event,
      );
    } catch (error) {
      if (visibilityDenials.has(/** @type {Error} */ (error).message))
        return undefined;
      throw error;
    }
  }

  /** @param {Agent} agent */
  tick(agent) {
    const scope = this.#scope(agent);
    if (!scope) return;
    const r = this.runtime,
      now = r.now();
    const worldHead = head(scope.world.db, "world"),
      gardenHead = head(scope.world.db, "garden");
    const stored = this.#state(scope);
    if (
      stored?.epoch === this.#epoch &&
      stored.worldSeq === worldHead &&
      stored.gardenSeq === gardenHead
    )
      return;
    r.memory.transaction(() => {
      const state = this.#state(scope);
      if (!state) {
        scope.memory.setState(STORE, {
          worldId: scope.worldId,
          generation: scope.generation,
          epoch: this.#epoch,
          worldSeq: worldHead,
          gardenSeq: gardenHead,
          nextAt: 0,
          queue: [],
        });
        return;
      }
      if (state.worldSeq > worldHead || state.gardenSeq > gardenHead) return;
      for (const item of state.queue) {
        if (
          item.status === "reserved" &&
          (state.epoch !== this.#epoch || item.expiresAt <= now)
        ) {
          item.status = "unknown";
          item.settledAt = now;
        }
      }
      state.epoch = this.#epoch;
      const visible =
        state.worldSeq < worldHead
          ? this.runtime.gaia.visibleEventsFor(agent.id, state.worldSeq, PAGE)
          : { events: [], nextAfter: state.worldSeq };
      // The source may carry private payload. Supplement only already
      // visible facts, and retain only event keys in the delivery queue.
      const world = /** @type {Source[]} */ (visible.events).flatMap(
        /** @returns {Source[]} */ (projection) => {
          if (projection.relation !== undefined) {
            const safe = societyFact(projection);
            return safe ? [safe] : [];
          }
          const { seq, type } = projection;
          const event = sourceFact(scope, { source: "world", seq, type });
          return event ? [event] : [];
        },
      );
      const garden = gardenPage(scope.world.db, state.gardenSeq);
      if (world.length || garden.length) {
        const view = this.#view(agent);
        for (const source of /** @type {const} */ (["world", "garden"])) {
          for (const event of source === "world" ? world : garden) {
            const relevance = this.#relevance(
              scope,
              agent,
              view,
              source,
              event,
            );
            if (relevance)
              enqueue(
                state,
                {
                  source,
                  seq: event.seq,
                  type: event.type,
                  ...(event.rootSeq !== undefined && {
                    rootSeq: event.rootSeq,
                  }),
                },
                relevance,
                now,
              );
          }
        }
      }
      state.worldSeq = visible.nextAfter;
      state.gardenSeq = garden.at(-1)?.seq ?? state.gardenSeq;
      trim(state, now);
      scope.memory.setState(STORE, state);
    });
  }

  /** @param {Agent} agent */
  next(agent) {
    const scope = this.#scope(agent);
    if (!scope) return undefined;
    const state = this.#state(scope),
      now = this.runtime.now();
    if (!state || state.epoch !== this.#epoch || state.nextAt > now)
      return undefined;
    if (
      state.queue.some(
        (item) => item.status === "reserved" && item.expiresAt > now,
      )
    )
      return undefined;
    const first = state.queue.find(
      (item) => isPending(item, now) && item.readyAt <= now,
    );
    return first && { id: first.id };
  }

  /** @param {Agent} agent @param {string} id @param {() => boolean|void} [reserveBudget] */
  begin(agent, id, reserveBudget) {
    const scope = this.#scope(agent);
    if (!scope) return undefined;
    const r = this.runtime,
      now = r.now();
    return r.memory.transaction(() => {
      const state = this.#state(scope),
        item = state?.queue.find((entry) => entry.id === id);
      if (
        !state ||
        state.epoch !== this.#epoch ||
        !item ||
        !isPending(item, now) ||
        state.nextAt > now ||
        item.readyAt > now ||
        state.queue.some(
          (entry) => entry.status === "reserved" && entry.expiresAt > now,
        )
      )
        return undefined;
      const relevance = this.#valid(scope, agent, item);
      if (!relevance) {
        state.queue = state.queue.filter((entry) => entry.id !== id);
        scope.memory.setState(STORE, state);
        return undefined;
      }
      if (reserveBudget?.() === false) return undefined;
      item.status = "reserved";
      item.intentIds = relevance.intentIds;
      state.nextAt = now + MIN_GAP;
      scope.memory.setState(STORE, state);
      return {
        id,
        worldId: scope.worldId,
        prompt: prompts[relevance.prompt],
        intentIds: relevance.intentIds,
        sourceRefs: [item.source],
      };
    });
  }

  /** @param {Agent} agent @param {string} id */
  current(agent, id) {
    const scope = this.#scope(agent);
    if (!scope) return false;
    const state = this.#state(scope),
      item = state?.queue.find((entry) => entry.id === id);
    if (
      state?.epoch !== this.#epoch ||
      item?.status !== "reserved" ||
      item.expiresAt <= this.runtime.now()
    )
      return false;
    const relevance = this.#valid(scope, agent, item);
    return (
      !!relevance &&
      (item.intentIds ?? []).every((id) => relevance.intentIds.includes(id))
    );
  }

  /** @param {string} agentId @param {string} id @param {string} turnId @param {()=>void} [settleBudget] */
  submitted(agentId, id, turnId, settleBudget) {
    return this.#settle(agentId, id, turnId, true, "unknown", settleBudget);
  }

  /** @param {string} agentId @param {string} id @param {string} turnId @param {"not-submitted"|"unknown"} state @param {()=>void} [settleBudget] */
  finish(agentId, id, turnId, state, settleBudget) {
    return this.#settle(agentId, id, turnId, false, state, settleBudget);
  }

  /** @param {string} agentId @param {string} id @param {string} turnId @param {boolean} ack @param {"not-submitted"|"unknown"} outcome @param {()=>void} [settleBudget] */
  #settle(agentId, id, turnId, ack, outcome, settleBudget) {
    const r = this.runtime,
      memory = r.memory.bind(agentId),
      now = r.now();
    return r.memory.transaction(() => {
      const state = /** @type {Queue} */ (memory.state(STORE));
      const item = state.queue?.find((entry) => entry.id === id);
      if (
        !item ||
        (item.turnId && item.turnId !== turnId) ||
        (item.status !== "reserved" && !(ack && item.status === "unknown"))
      )
        return false;
      item.turnId = turnId;
      item.status = ack ? "presented" : "unknown";
      item.settledAt = now;
      if (!ack && outcome === "not-submitted") {
        state.queue = state.queue.filter((entry) => entry.id !== id);
        if (item.attempts + 1 < MAX_ATTEMPTS && item.expiresAt > now) {
          state.queue.push({
            ...item,
            id: randomUUID(),
            status: "pending",
            attempts: item.attempts + 1,
            readyAt: Math.max(state.nextAt, now + 5_000 * 2 ** item.attempts),
            turnId: undefined,
            intentIds: undefined,
            settledAt: undefined,
          });
        }
      }
      trim(state, now);
      settleBudget?.();
      memory.setState(STORE, state);
      return true;
    });
  }
}
