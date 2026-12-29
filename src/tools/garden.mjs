import { randomUUID } from "node:crypto";
import { z } from "zod";
import { mediaLease } from "./media-lease.mjs";
import {
  offerGardenCareExperience,
  offerGardenPropertyGiftExperience,
} from "../gaia/experience.mjs";
import {
  gardenPauseReason,
  allowsGardenPropertyRole,
  performGardenAction,
  subjectGardenView,
  subjectGardenGifts,
} from "../home/garden-console.mjs";
import {
  gardenPublicSnapshot,
  gardenPlantSnapshot,
  renderGardenPlantSnapshot,
} from "../home/garden-public.mjs";
import { astralGardenPlace } from "../gaia/astral-world.mjs";
import { renderHomeScene } from "../home/scene-view.mjs";
import { gardenDelegationScope } from "../home/garden-delegations.mjs";
import { parseGardenAction } from "../home/garden-service.mjs";
import { supportsMessageImages } from "../backends/capabilities.mjs";
import { DESKTOP_CONVERSATION } from "../home/desktop-decision.mjs";

/** @param {{requestId:string,kind:string,args:Record<string,unknown>}} input @param {any} runtime @param {any} ctx */
export function gardenActionInput(input, runtime, ctx) {
  if (input.kind === "serve_food")
    runtime.assertSafeOutput(ctx, JSON.stringify(input.args));
  if (Object.hasOwn(input.args, "kind")) throw Error("INVALID_REQUEST");
  return {
    requestId: input.requestId,
    action: { ...input.args, kind: input.kind },
  };
}

/** @param {{requestId:string,kind:string,args:Record<string,unknown>}} input @param {any} runtime @param {any} ctx */
export function validateGardenActionInput(input, runtime, ctx) {
  parseGardenAction(gardenActionInput(input, runtime, ctx));
}

export const gardenToolNames = ["garden_read", "garden_act"];
// Management data belongs to an active subject or desktop turn.
export function gardenManagementTurn(runtime, ctx, agentId) {
  const subjectTurn = ctx.conversation === "@subject" && !ctx.runtimeKind;
  const desktopTurn =
    ctx.desktopUnified &&
    ctx.runtimeKind === "desktop" &&
    ctx.conversation === DESKTOP_CONVERSATION &&
    runtime.desktopVisits.live?.visits.has(agentId);
  return (
    (subjectTurn || desktopTurn) &&
    !ctx.intentOnly &&
    !ctx.scheduleRunId &&
    ctx.turnId &&
    runtime.running.get(agentId + "|" + ctx.conversation) === ctx
  );
}

export function gardenPublicScope(conversation) {
  return (
    conversation === "@subject" ||
    conversation === DESKTOP_CONVERSATION ||
    /^(group|private):\d+$/.test(conversation || "")
  );
}

const gardenViews = [
  "overview",
  "public",
  "image",
  "timeline",
  "plant_history",
  "digest",
  "ack_digest",
  "plant",
  "plant_image",
  "gifts",
  "almanac",
  "gate_history",
];

export const gardenDefinitions = {
  garden_read: [
    "查看小窝花园。花园按桥接服务的运行时间生长，桌面小窝断线期间也会生长。public 读整园，image 生成星屿花园的整园照片，返回的手帐文字与整园描述可单独阅读。timeline 可用 factId 查询具体记录，或按 fromDay、toDay、plot、type、cropId 和 limit 查年表，plant_history 按 plantId、plot 或 cropId 查手帐，可用 type 找最近一次照料。下一页沿用查询并填 cursor。digest 看自己还未读到的园内变化，不改变已读位置。取得 readToken 的主人格或获准经营的桌面角色确认看过便笺后，可在同一回合用 ack_digest 提交刚才返回的 readToken，确认自己当时看到的范围。plant 和 plant_image 用 plot、plantId 或 cropId 读单株；多个同种时请用返回的 plantId 选择。九格旧照选定一格后，可以沿花卡给的 referenceDay 和 plot 再看那天的 plant_image。经营概览的 gateHistory 记着最近的三季布置，gate_history 能翻阅历季公开的园门样式。只有手帐事实支持时才断言时间、照料者或亲历。图像生成成功会返回 mediaId，可用本会话已有的 qq_send 或桌面聊天的 desktop_room_decide({action:'say',mediaId,text?}) 分享；再次分享原照用原 mediaId。读取不会发送或消耗经营次数。获准经营的主人格或在场桌面角色用 overview（或省略）查看经营详情，其中 scene 是昼夜现场，observations 是可引用的亲历证据，highlights 是未确认动态，followups 是已经抵达的花园回响，其中邻株结种的 surprise 引用手帐 factId，不代表你亲眼见到结种；observations 的 surprise 带角色日记可引用的 evidenceId。rumors 是已经听说的园艺传闻，boardNotes 与地块 note 是伙伴留言。普通主人格或获准经营的桌面角色可用 gifts 查看自己的礼物。获准经营时，gifts 和 overview 的 tray 列出自己的可分食物和客人，管理员就是主人。gifts 和 overview 同时有手作配方 craftRecipes、已陈列的 communityShelves、园角设施和已有的明日气象提示。almanac 可公开查看全园已发现的植物图鉴与花色，overview 有 almanacSummary。",
    z.strictObject({
      view: z.string().min(1).max(40).meta({ enum: gardenViews }).optional(),
      plantId: z.string().uuid().optional(),
      referenceDay: z.number().int().positive().optional(),
      plot: z.number().int().min(1).max(9).optional(),
      cropId: z.string().trim().min(1).max(60).optional(),
      factId: z.number().int().positive().safe().optional(),
      fromDay: z.number().int().positive().safe().optional(),
      toDay: z.number().int().positive().safe().optional(),
      type: z.string().min(1).max(60).optional(),
      actorId: z.string().min(1).max(64).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      cursor: z.string().min(1).max(2048).optional(),
      readToken: z.string().uuid().optional(),
    }),
  ],
  garden_act: [
    '在获准的主人格或桌面回合经营花园，或处理管理员私聊的浇水委托。管理员私聊明确委托时用 {"requestId":"water-001","kind":"delegate_water","args":{"eventId":"来信记录ID"}}，可在 args 加 plot。eventId 填本轮已展示的原始来信记录 ID，省略 plot 表示给当前缺水的地浇水。以下动作名填 kind，括号内字段放入 args。用 delegate_status/delegate_cancel（delegationId）回查或应明确要求撤回。主人格看到 garden-watering 收件后，用 delegate_step/delegate_dismiss={delegationId} 处理或放下。每步最多浇一块地，续作使用新 requestId。桌面小窝关闭时，获准经营的主人格也可以直接经营。每次一个动作，用 garden_read 查看当前地块与价格。kind=plant，args={plot,cropId,buyPrice?}，buyPrice 为缺种时同笔购买的单价；buy_seed={cropId,quantity,price}；buy_fertilizer={quantity,price}；water/fertilize/harvest/clear={plot,plantId}；sell={harvestId,quantity,price}；gift={harvestId,quantity,recipient:{kind,id}}，收件人须与赠送者不同。成功后收件人可在 gifts 的 personalGifts.receivedBatches 查到新收到的收成；有原经营权限时，可使用该批次 ID 出售、手作或转赠。旧赠收历史仍可查。事件、神秘种子、遮棚和礼物操作可从 overview 的 event.actions、mysteryPlantActions、地块 shelterAction 和 giftActions 获取对应 kind 与参数。故事抉择用 choose_event={eventId,choiceId,harvestId?,plot?,itemId?,cropId?,referenceDay?,text?}，从 event.actions 原样取参数；园桌会给出可用的收成或自己的物品，有 textPrompt 时在 args.text 写下 1–120 字的名字或诗行。薄荷饮随花园时钟融化，晚来的伙伴也能尝。有些故事一次定案，有些可以轮流猜豆、挪风车或随后揭晓。尚有人留下的活动在 gardenProjects 中，沿用其中 actions 返回的 kind 和 args。成熟凤仙地块的 podAction 可弹一次果荚，种子收进公共种袋，花仍可收获。隔日回响会在相应花园时间送达。craft_gift={recipeId,harvestIds,price,recipient?,note?} 使用 craftRecipes 的当前工本费和原料，依据每日购礼预算；不填收件人则自己收好；craft_gift、buy_gift 和 send_gift 成功即交付，直送时可附私人赠言。请伙伴和主人吃点心用 serve_food={servings:[{itemId,recipient,note?}]}。从 tray.food 选烤玉米、茶等已有的食物，从 tray.guests 复制 recipient，主人是 {kind:"admin",id:"administrator"}。一次经营动作分送 1–12 份，可逐份附私人赠言。canSplit 为真的整根烤玉米和整杯茶可在同一盘里对不同客人重复填同一 itemId，原件按人数均分，回执 sourceItemId 指原件。小份只能整份转赠或食用。整盘成功看 served 各份收件人与 transferId，失败都不送。收件人可用 use_gift={itemId} 自己吃，送达不代表吃过。build_facility={facilityId,price} 使用 facilities 的当前造价。display_gift 和 withdraw_gift 的 slot 可选第 1 至 16 格。公开摆放的物品先收回再陈列或借出。小镇纪念品每种只可持有一件，架上也算持有。转赠沿用 send_gift，成功后撤下原主陈列。同种已在收件人手中时保留原物。风物陈列只展示固定外观。占用、借出及旧赠礼待回复期间无法消费或转赠。物品消费后只保留历史引用。set_board_note={scope,plot?,text} 可给全园（scope="garden"）或指定地块（scope="plot"，必须填 plot）留言，去掉两端空白后最多 120 字，传空字符串清除。每轮最多写 3 次，独立于经营额度。收获优先项带 hasNote 时先看地块留言。拆种子盲盒和特定收获可以返回 surprise，其 evidenceId 可用于角色日记引用，factId 可用 timeline 查询。交易 price 是总价。直接调用与 Gaia 场所 use-service 共用原请求回执。同一动作重试用原 requestId 和参数；GAIA_BACKLOG_PENDING 时等进度赶上再按原请求重试。已加入 Gaia 的居民实际收到浇水回执后，可在 @gaia 回忆这次照料；重试同一回执不会重复归档。',
    z.strictObject({
      requestId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
      kind: z.string().min(1).max(40),
      args: z.record(z.string(), z.unknown()),
    }),
  ],
};

const lastImage = new WeakMap();
const shownDigests = new WeakMap();

function activeRead(runtime, ctx) {
  const role = runtime.assertActive(ctx);
  if (
    !gardenPublicScope(ctx.conversation) ||
    (ctx.runtimeKind && ctx.runtimeKind !== "desktop") ||
    (!ctx.desktopUnified &&
      (ctx.desktopScreenObserved || ctx.desktopPrivateObservation))
  )
    throw Error("TOOL_DISABLED");
  if (!runtime.home.garden.initialized()) throw Error("GARDEN_NOT_INITIALIZED");
  return role;
}

async function gardenImage(runtime, ctx, snapshot, render) {
  const role = activeRead(runtime, ctx);
  const now = runtime.now();
  const fallback = (reason) => ({
    ...snapshot,
    imageAvailable: false,
    modelImageAttached: false,
    reason,
    notice: "花园图暂未生成；可分享本快照的文字。",
  });
  const perRole = lastImage.get(runtime) || new Map();
  lastImage.set(runtime, perRole);
  if (perRole.has(role.id) && now - perRole.get(role.id) < 5000)
    return fallback("GARDEN_IMAGE_BUSY");
  perRole.set(role.id, now);
  let buffer, saved;
  try {
    buffer = await render(snapshot, {
      signal: AbortSignal.any([
        ctx.controller.signal,
        AbortSignal.timeout(20_000),
      ]),
    });
    activeRead(runtime, ctx);
    saved = runtime.media.put(role.id, buffer, "image/png", {
      saved: true,
      kind: "garden-snapshot",
      title: snapshot.name || "小窝花园",
      conversation: ctx.conversation,
      gardenSnapshot: true,
      createdAt: snapshot.capturedAt,
    });
  } catch {
    activeRead(runtime, ctx);
    return fallback("GARDEN_IMAGE_UNAVAILABLE");
  }
  const backend = runtime.config.backends.find((b) => b.id === role.backendId);
  const modelImageAttached =
    !!backend && (supportsMessageImages(backend) || backend.vision === true);
  const image = {
    ...snapshot,
    imageAvailable: true,
    modelImageAttached,
    mediaId: saved.id,
    mimeType: saved.mimeType,
    notice: "可以使用当前会话已有的发送工具与权限分享这张快照。",
  };
  if (!modelImageAttached) return image;
  return {
    [mediaLease]: () => {
      try {
        activeRead(runtime, ctx);
        return true;
      } catch {
        return false;
      }
    },
    content: [
      { type: "text", text: JSON.stringify(image) },
      { type: "image", mimeType: "image/png", data: buffer.toString("base64") },
    ],
  };
}

export function gardenTool(
  runtime,
  ctx,
  name,
  input,
  render,
  renderPlant = renderGardenPlantSnapshot,
) {
  const role =
    name === "garden_read"
      ? activeRead(runtime, ctx)
      : runtime.assertActive(ctx);
  const garden = runtime.home.garden;
  const subjectTurn = ctx.conversation === "@subject" && !ctx.runtimeKind;
  const runningTurn = gardenManagementTurn(runtime, ctx, role.id);
  const manages = runningTurn && allowsGardenPropertyRole(runtime, role.id);
  if (name === "garden_read") {
    const { view = "overview", readToken, ...query } = input;
    if (query.referenceDay !== undefined) {
      if (
        readToken !== undefined ||
        !["plant", "plant_image"].includes(view) ||
        !query.plot ||
        Object.keys(query).some(
          (key) => !["referenceDay", "plot"].includes(key),
        )
      )
        throw Error("INVALID_REQUEST");
      const now = runtime.now();
      const snapshot = garden.calendar.events.memories.historicalCard(
        query.referenceDay,
        query.plot,
        garden.observe(now),
        now,
      );
      return view === "plant_image"
        ? gardenImage(runtime, ctx, snapshot, renderPlant)
        : snapshot;
    }
    if (readToken !== undefined && view !== "ack_digest")
      throw Error("INVALID_REQUEST");
    if (view === "gifts") {
      if ((!subjectTurn || ctx.intentOnly || ctx.scheduleRunId) && !manages)
        throw Error("TOOL_DISABLED");
      return offerGardenPropertyGiftExperience(
        runtime,
        ctx,
        subjectGardenGifts(runtime, role.id),
        () =>
          (subjectTurn && !ctx.intentOnly && !ctx.scheduleRunId) ||
          (gardenManagementTurn(runtime, ctx, role.id) &&
            allowsGardenPropertyRole(runtime, role.id)),
      );
    }
    if (view === "overview" && manages)
      return subjectGardenView(runtime, role.id, ctx.turnId, true, {
        ctx,
        current: () =>
          gardenManagementTurn(runtime, ctx, role.id) &&
          allowsGardenPropertyRole(runtime, role.id),
      });
    if (!gardenViews.includes(view)) throw Error("INVALID_REQUEST");
    if (view === "gate_history") {
      if (Object.keys(query).length) throw Error("INVALID_REQUEST");
      return { gateHistory: garden.calendar.events.memories.gateHistory() };
    }
    if (view === "almanac") {
      if (Object.keys(query).length) throw Error("INVALID_REQUEST");
      return garden.almanac();
    }
    const publicView = !(runningTurn && (subjectTurn || manages));
    if (query.cropId) {
      const crops = garden.requireState().settings.crops;
      if (!Object.hasOwn(crops, query.cropId))
        query.cropId =
          Object.keys(crops).find((id) => crops[id].name === query.cropId) ??
          query.cropId;
    }
    switch (view) {
      case "timeline":
        if (publicView && query.actorId !== undefined)
          throw Error("INVALID_REQUEST");
        return garden.timeline(query, { publicView });
      case "plant_history":
        return garden.plantHistory(query, { publicView });
      case "digest":
      case "ack_digest": {
        const identity = {
          kind: "agent",
          id: role.id,
          generation: runtime.home.generation(role.id),
        };
        if (view === "ack_digest") {
          if (publicView) throw Error("TOOL_DISABLED");
          const shown = shownDigests.get(ctx);
          if (
            !shown ||
            shown.readToken !== readToken ||
            shown.turnId !== ctx.turnId ||
            shown.generation !== identity.generation
          )
            throw Error("INVALID_REQUEST");
          garden.ackDigest(identity, shown.through);
          return { acknowledged: true };
        }
        const { through, ...digest } = garden.digest(identity, { publicView });
        if (publicView) return digest;
        const token = randomUUID();
        // Bind confirmation to the observed watermark, before any later facts arrive.
        shownDigests.set(ctx, {
          readToken: token,
          through,
          generation: identity.generation,
          turnId: ctx.turnId,
        });
        return { ...digest, readToken: token };
      }
    }
    // Sharing observes the garden without running the clock's reward settlement.
    const isPlant = view === "plant" || view === "plant_image";
    if (isPlant && !query.plot && !query.plantId && !query.cropId)
      throw Error("INVALID_REQUEST");
    const now = runtime.now();
    const state = garden.observe(now);
    const running = state.running && !gardenPauseReason(runtime);
    if (isPlant) {
      const detail = garden.plantHistory(
        { plantId: query.plantId, plot: query.plot, cropId: query.cropId },
        { publicView: true },
      );
      const snapshot = gardenPlantSnapshot(state, detail, {
        now,
        running,
        plot: query.plot,
      });
      return view === "plant_image" && snapshot.plantId
        ? gardenImage(runtime, ctx, snapshot, renderPlant)
        : snapshot;
    }
    const snapshot = gardenPublicSnapshot(state, { now, running });
    return view === "image"
      ? gardenImage(
          runtime,
          ctx,
          snapshot,
          render ??
            ((_, options) =>
              renderHomeScene({ place: astralGardenPlace(runtime) }, options)),
        )
      : {
          ...snapshot,
          imageRequest: {
            tool: "garden_read",
            arguments: { view: "image" },
            result: "mediaId",
          },
        };
  }
  const delegations = runtime.home.gardenDelegations;
  if (gardenDelegationScope(ctx.conversation)) {
    if (input.kind === "delegate_water")
      return delegations.submit(ctx, input.requestId, input.args);
    if (["delegate_status", "delegate_cancel"].includes(input.kind))
      return delegations.origin(ctx, input.kind, input.args);
    throw Error("TOOL_DISABLED");
  }
  if (subjectTurn && ["delegate_step", "delegate_dismiss"].includes(input.kind))
    return delegations.execute(ctx, input.kind, input.requestId, input.args);
  if (!manages) throw Error("GARDEN_ROLE_UNAVAILABLE");
  if (input.kind.startsWith("delegate_")) throw Error("TOOL_DISABLED");
  const receipt = performGardenAction(
    runtime,
    { kind: "agent", id: role.id, turnId: ctx.turnId },
    gardenActionInput(input, runtime, ctx),
  );
  return offerGardenCareExperience(
    runtime,
    ctx,
    receipt,
    () =>
      gardenManagementTurn(runtime, ctx, role.id) &&
      allowsGardenPropertyRole(runtime, role.id),
  );
}
