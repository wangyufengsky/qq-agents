// @ts-check
import { legacyGardenReplay } from "./property-economy.mjs";
import { offerGardenSurprises } from "./garden-observations.mjs";
import {
  deliveredPropertyGift,
  propertyGiftRef,
} from "./property-gift-evidence.mjs";
import {
  currentGardenCareFact,
  currentSocietyFact,
  gardenCareFact,
  societyFact,
} from "../memory/world-experience.mjs";
import { recordWorldIntentionFeedback } from "../memory/world-intentions.mjs";
import { createHash } from "node:crypto";
import { observedAstralSigns, rememberAstralSign } from "./observe-compact.mjs";

/** @param {any} runtime @param {any} ctx @param {string} tool @param {any} seen */
export function currentWorldExperience(runtime, ctx, tool, seen) {
  // A pause, a closed desktop window or a superseded turn can revoke the
  // capability while the backend is still encoding a successful read.
  try {
    runtime.assertActive(ctx);
  } catch {
    return false;
  }
  const world = runtime.gaia.boundWorld(ctx.agentId);
  if (!world) return false;
  if (tool === "gaia_observe") {
    let now;
    try {
      now = world.observe(ctx.agentId);
    } catch (error) {
      if (error instanceof Error && error.message === "GAIA_TARGET_UNAVAILABLE")
        return false;
      throw error;
    }
    // A plant may grow between encoding and receipt. Only loss of visibility
    // invalidates a historical observation; progression itself does not.
    if (now.worldId !== seen.worldId || now.place.id !== seen.place.id)
      return false;
    const visible = new Set(
      now.entities.map((/** @type {any} */ entity) => entity.id),
    );
    const exits = new Set(
      now.exits.map((/** @type {any} */ place) => place.id),
    );
    return (
      seen.entities.every((/** @type {any} */ entity) =>
        visible.has(entity.id),
      ) && seen.exits.every((/** @type {any} */ place) => exits.has(place.id))
    );
  }
  const now = world.actionStatus(ctx.agentId, seen.requestId);
  return now.worldId === seen.worldId && now.requestId === seen.requestId;
}

const observationLimit = 24;

/** @typedef {import("../memory/world-experience.mjs").SocietyFact} SocietyFact */
/** @typedef {{key:unknown[],body:string,payload:Record<string,unknown>}} ExperienceEntry */

/** @param {unknown} value @param {number} limit */
function visibleText(value, limit) {
  if (typeof value !== "string") return undefined;
  const clean = [...value.trim()]
    .slice(0, limit)
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? " " : character;
    })
    .join("")
    .trim();
  return clean || undefined;
}

/** @param {any} view @returns {ExperienceEntry[]} */
function workExperiences(view) {
  return view.entities
    .filter(
      (/** @type {{kind:string}} */ entry) => entry.kind === "created-item",
    )
    .slice(0, observationLimit)
    .flatMap((/** @type {any} */ entry) => {
      const source = societyFact(entry.source);
      const label = visibleText(entry.label, 80);
      if (!source || source.entityId !== entry.id || !label) return [];
      const placeLabel = visibleText(view.place.label, 100);
      const description = visibleText(entry.description, 240);
      const creatorAvatarId = visibleText(entry.creatorAvatarId, 100);
      const stage = visibleText(entry.state.stage, 60);
      const displayed = entry.state.displayed === true;
      const object = {
        id: entry.id,
        kind: "created-item",
        version: entry.version,
        label,
        ...(description && { description }),
        ...(creatorAvatarId && { creatorAvatarId }),
        ...(stage && { stage }),
        displayed,
      };
      return [
        {
          key: ["object", view.place.id, entry.id, entry.version, source.seq],
          body: `在模拟世界的${placeLabel ?? view.place.id}${displayed ? "看见陈列的作品" : "看见作品"}「${label}」${stage ? "（状态 " + stage + "）" : ""}。${description ? " 作品描述：" + description : ""}${creatorAvatarId ? " 创作者化身：" + creatorAvatarId + "。" : ""}`,
          payload: {
            observationId: view.observationId,
            placeId: view.place.id,
            ...(placeLabel && { placeLabel }),
            object,
            objectSource: source,
          },
        },
      ];
    });
}

/** Only retain fields with an established personal-history policy. Provider
 * objects, transport tokens, unfiltered event payloads and future pack fields
 * must not become searchable here by virtue of being present in a tool result.
 * @param {string} tool @param {any} view
 */
function experience(tool, view) {
  if (tool === "gaia_observe") {
    const placeLabel =
      !view.place.visited && visibleText(view.place.label, 100);
    const objects = view.entities
      .slice(0, observationLimit)
      .map((/** @type {any} */ entity) => {
        const label =
          entity.kind !== "created-item" &&
          !view.place.visited &&
          visibleText(entity.label, 80);
        const result = {
          id: entity.id,
          kind: entity.kind,
          version: entity.version,
          ...(label && { label }),
        };
        if (!["plant", "potted-plant", "garden-plant"].includes(entity.kind))
          return result;
        return {
          ...result,
          ...(typeof entity.state.cropId === "string" && {
            cropId: entity.state.cropId,
          }),
          stage: entity.state.stage,
          moist: entity.state.moist,
        };
      });
    const facts = view.facts
      .slice(0, observationLimit)
      .map((/** @type {any} */ event) => ({
        seq: event.seq,
        type: event.type,
        atMs: event.atMs,
      }));
    const activities = (view.creation?.scenes?.activities ?? [])
      .slice(0, observationLimit)
      .flatMap((/** @type {any} */ activity) => {
        const label = visibleText(activity.label, 80);
        return label
          ? [{ id: activity.id, packId: activity.packId, label }]
          : [];
      });
    const available = activities
      .map((/** @type {{label:string}} */ activity) => activity.label)
      .join("、");
    return {
      key: ["observation", view.observationId],
      body: `在世界地点 ${placeLabel || view.place.id} 看见：${objects.map((/** @type {any} */ e) => [e.label, e.id, e.cropId, e.stage, typeof e.moist === "boolean" ? (e.moist ? "湿润" : "干燥") : null].filter(Boolean).join(" ")).join("、") || "没有可见物件"}。${available ? " 此地定义的活动：" + available + "。" : ""}`,
      payload: {
        observationId: view.observationId,
        placeId: view.place.id,
        ...(placeLabel && { placeLabel }),
        ...(activities.length > 0 && { activities }),
        objects,
        facts,
      },
    };
  }
  return {
    key: ["action", view.requestId, view.status, view.eventSeq ?? null],
    body: `收到世界行动 ${view.action} 的回执，状态为 ${view.status}${view.reason ? "（" + view.reason + "）" : ""}。`,
    payload: {
      requestId: view.requestId,
      action: view.action,
      status: view.status,
      eventSeq: view.eventSeq,
      activityId: view.activityId,
      reason: view.reason,
    },
  };
}

/** @param {unknown} value @returns {SocietyFact[]} */
function societyFacts(value) {
  return Array.isArray(value)
    ? value.flatMap((row) => {
        const fact = societyFact(row);
        return fact ? [fact] : [];
      })
    : [];
}

/** @param {SocietyFact} fact @returns {ExperienceEntry} */
function societyExperience(fact) {
  return {
    key: ["society", fact.seq],
    body: `在模拟世界的社区历史中${fact.relation === "participant" ? "确认自己参与的事实" : "看到公共事实"}：${fact.type}。`,
    payload: { societyFact: fact, eventSeq: fact.seq },
  };
}

/** @param {any} runtime @param {any} ctx @param {{worldId:string,logicalMs?:number,events:unknown[]}} projection @param {()=>boolean} current */
export function offerSocietyHistory(
  runtime,
  ctx,
  projection,
  current = () => true,
) {
  return stageExperiences(
    runtime,
    ctx,
    "gaia_history",
    projection,
    current,
    societyFacts(projection.events),
    [],
  );
}

/** @param {any} runtime @param {any} ctx @param {string} tool @param {any} projection @param {()=>boolean} current @param {any} [output] */
export function offerWorldExperience(
  runtime,
  ctx,
  tool,
  projection,
  current,
  output = projection,
) {
  const delivered =
    output === projection
      ? projection
      : {
          ...projection,
          entities: [],
          facts: [],
          society: output.society,
          creation: output.creation,
        };
  const socialAction =
    ["society", "creation", "creation-scene", "subworld"].includes(
      projection.domain,
    ) && projection.eventSeq !== undefined;
  const facts =
    tool === "gaia_observe"
      ? societyFacts(delivered.society?.history)
      : socialAction
        ? societyFacts([projection.societyFact])
        : [];
  // A society receipt and a later history read name the exact same fact.
  // Do not create a second generic receipt root for that event.
  const works = tool === "gaia_observe" ? workExperiences(delivered) : [];
  return stageExperiences(
    runtime,
    ctx,
    tool,
    output,
    current,
    facts,
    socialAction ? [] : [experience(tool, delivered), ...works],
    projection,
  );
}

/** @param {any} runtime @param {any} ctx @param {string} worldId @param {any} ref @param {any} gift */
function recordPropertyGiftExperience(runtime, ctx, worldId, ref, gift) {
  const role = runtime.agent(ctx.agentId);
  const name =
    visibleText(gift.name, 80) || (ref.kind === "batch" ? "收成" : "物品");
  runtime.memory.bind(ctx.agentId).append({
    dedupe: experienceKey([
      worldId,
      "property-gift",
      ref.kind,
      ref.id,
      ref.generation,
    ]),
    kind: "gaia.experience",
    direction: "internal",
    origin: "gaia",
    status: "observed",
    conversation: "@gaia",
    connectionId: role.connectionId,
    observedAt: new Date(runtime.now()).toISOString(),
    body: `收到了花园礼物「${name}」。`,
    payload: { worldId, propertyGift: ref },
  });
}

/** @param {any} runtime @param {any} ctx @param {any} projection @param {()=>boolean} current */
export function offerGardenPropertyGiftExperience(
  runtime,
  ctx,
  projection,
  current,
) {
  const world = runtime.gaia.gardenPropertyWorld();
  if (!world) return projection;
  const { id: worldId } = world.db.prepare("SELECT id FROM world").get();
  const generation = runtime.home.generation(ctx.agentId);
  const receiver = projection.personalGifts;
  const refs = [
    ...(receiver.received ?? []).map((/** @type {any} */ gift) => ({
      kind: "item",
      id: gift.id,
      generation,
    })),
    ...(receiver.nativeReceived ?? []).map((/** @type {any} */ gift) => ({
      kind: "item",
      id: gift.id,
      generation,
      eventSeq: gift.eventSeq,
    })),
    ...(receiver.receivedBatches ?? []).map((/** @type {any} */ gift) => ({
      kind: "batch",
      id: gift.transferId,
      generation,
    })),
  ].flatMap((raw) => {
    const ref = propertyGiftRef(raw);
    return ref && deliveredPropertyGift(world.db, ctx.agentId, ref)
      ? [ref]
      : [];
  });
  if (!refs.length) return projection;
  const authorized = () => {
    try {
      runtime.assertActive(ctx);
      return (
        runtime.gaia.gardenPropertyWorld() === world &&
        runtime.home.generation(ctx.agentId) === generation &&
        current() &&
        refs.every((ref) => deliveredPropertyGift(world.db, ctx.agentId, ref))
      );
    } catch {
      return false;
    }
  };
  runtime.stageToolOutput(ctx, projection, [
    {
      value: projection,
      expected: structuredClone(projection),
      current: authorized,
      commit() {
        if (!authorized()) return false;
        runtime.memory.transaction(() => {
          for (const ref of refs) {
            const gift = deliveredPropertyGift(world.db, ctx.agentId, ref);
            if (gift)
              recordPropertyGiftExperience(runtime, ctx, worldId, ref, gift);
          }
        });
        return true;
      },
    },
    { value: { status: "withheld" } },
  ]);
  return projection;
}

/** @param {any} runtime @param {any} ctx @param {any} receipt @param {()=>boolean} current */
export function offerGardenCareExperience(runtime, ctx, receipt, current) {
  if (receipt[legacyGardenReplay]) return receipt;
  if (receipt.surprise)
    return offerGardenSurprises(runtime, ctx, receipt, current);
  if (!receipt.careFactId) return receipt;
  const world = runtime.gaia.boundWorld(ctx.agentId);
  if (!world) {
    const { careFactId: _source, ...legacyReceipt } = receipt;
    return legacyReceipt;
  }
  const { id: worldId } = world.db.prepare("SELECT id FROM world").get();
  const fact = gardenCareFact(
    runtime,
    ctx.agentId,
    receipt.careFactId,
    worldId,
  );
  if (!fact) return receipt;
  return stageExperiences(
    runtime,
    ctx,
    "garden_act",
    receipt,
    () =>
      runtime.gaia.boundWorld(ctx.agentId) === world &&
      current() &&
      currentGardenCareFact(runtime, ctx.agentId, fact, worldId),
    [],
    [
      {
        key: ["garden", fact.id],
        body: `给花园第 ${fact.plot} 号地块的${fact.name || "植株"}浇水。`,
        payload: { gardenCareFact: fact },
      },
    ],
    { worldId },
  );
}

/** @param {unknown[]} key */
function experienceKey(key) {
  return (
    "gaia-experience:" +
    createHash("sha256").update(JSON.stringify(key)).digest("hex")
  );
}

/** @param {ReturnType<import("../memory/store.mjs").MemoryStore["bind"]>} memory
 * @param {string} worldId @param {ExperienceEntry} entry @param {unknown} avatarId
 */
function experienceDedupe(memory, worldId, entry, avatarId) {
  const key = [worldId, ...entry.key];
  const legacy = experienceKey(key);
  const source = societyFact(
    entry.payload.objectSource ?? entry.payload.societyFact,
  );
  if (typeof avatarId !== "string" || !source) return legacy;
  const previous = memory.db
    .prepare(
      `
    SELECT json_extract(payload,'$.observedAvatarId') AS avatarId,
           json_extract(payload,'$.societyFact.relation') AS relation
    FROM events WHERE agent_id=? AND dedupe=?
  `,
    )
    .get(memory.agentId, legacy);
  // Pre-upgrade participant records without a stored avatar can be replayed
  // only by a current participant, whose membership is checked on delivery.
  if (
    previous?.avatarId === avatarId ||
    (previous?.avatarId === null &&
      previous.relation === "participant" &&
      source.relation === "participant")
  )
    return legacy;
  return experienceKey([...key, avatarId]);
}

/** @param {any} runtime @param {any} ctx @param {string} tool @param {any} projection @param {()=>boolean} current
 * @param {SocietyFact[]} facts @param {ExperienceEntry[]} entries
 * @param {{worldId:string,logicalMs?:number,avatar?:{id:string},place?:{id:string},astral?:ReturnType<typeof import("./observe-compact.mjs").localAstralView>}} [scope]
 */
function stageExperiences(
  runtime,
  ctx,
  tool,
  projection,
  current,
  facts,
  entries,
  scope = projection,
) {
  const { worldId, logicalMs } = scope;
  const expected = structuredClone(projection);
  const history = facts.map(societyExperience);
  const sources = new Map(facts.map((fact) => [fact.seq, fact]));
  for (const fact of societyFacts(
    entries.map(({ payload }) => payload.objectSource),
  )) {
    sources.set(fact.seq, fact);
  }
  const sourceFacts = [...sources.values()];
  const authorized = () => {
    try {
      runtime.assertActive(ctx);
      return (
        current() &&
        sourceFacts.every((fact) =>
          currentSocietyFact(runtime, ctx.agentId, worldId, fact, ctx),
        )
      );
    } catch {
      return false;
    }
  };
  runtime.stageToolOutput(ctx, projection, [
    {
      value: projection,
      expected,
      current: authorized,
      commit() {
        if (!authorized()) return false;
        const memory = runtime.memory.bind(ctx.agentId);
        if (
          tool === "gaia_observe" &&
          projection.as_of &&
          scope.astral &&
          scope.avatar &&
          scope.place
        ) {
          const world = runtime.gaia.boundWorld(ctx.agentId);
          if (world)
            rememberAstralSign(
              world.db,
              scope.avatar.id,
              scope.place.id,
              projection.as_of.seq,
              observedAstralSigns(scope.astral),
            );
        }
        const now = runtime.now();
        const observedAvatarId = sourceFacts.length
          ? runtime.gaia
              .boundWorld(ctx.agentId)
              ?.db.prepare("SELECT entity_id FROM avatars WHERE agent_id=?")
              .get(ctx.agentId)?.entity_id
          : undefined;
        memory.store.transaction(() => {
          const connectionId = runtime.agent(ctx.agentId).connectionId;
          for (const entry of [...entries, ...history]) {
            const source = societyFact(entry.payload.societyFact);
            if (source?.type === "society.item.delivered" && source.entityId) {
              const ref = propertyGiftRef({
                kind: "item",
                id: source.entityId,
                generation: runtime.home.generation(ctx.agentId),
                eventSeq: source.seq,
              });
              const world = runtime.gaia.boundWorld(ctx.agentId);
              const gift =
                ref &&
                world &&
                deliveredPropertyGift(world.db, ctx.agentId, ref);
              if (ref && gift) {
                recordPropertyGiftExperience(runtime, ctx, worldId, ref, gift);
                continue;
              }
            }
            memory.append({
              dedupe: experienceDedupe(
                memory,
                worldId,
                entry,
                observedAvatarId,
              ),
              kind: "gaia.experience",
              direction: "internal",
              origin: "gaia",
              status: "observed",
              conversation: "@gaia",
              connectionId,
              observedAt: new Date(now).toISOString(),
              body: entry.body,
              payload: {
                worldId,
                logicalMs,
                tool,
                ...(typeof ctx.turnId === "string" && { turnId: ctx.turnId }),
                ...entry.payload,
                ...((entry.payload.societyFact || entry.payload.objectSource) &&
                typeof observedAvatarId === "string"
                  ? { observedAvatarId }
                  : {}),
              },
            });
          }
          if (tool === "gaia_act" || tool === "gaia_action_status") {
            const { requestId, status, eventSeq, activityId } = expected;
            recordWorldIntentionFeedback(
              memory,
              expected.worldId,
              {
                requestId,
                status,
                ...(eventSeq !== undefined && { eventSeq }),
                ...(activityId !== undefined && { activityId }),
              },
              now,
            );
          }
        });
        return true;
      },
    },
    { value: { status: "withheld" } },
  ]);
  return projection;
}
