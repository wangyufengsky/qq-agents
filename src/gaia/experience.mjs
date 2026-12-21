// @ts-check
import { receiptPage } from "./long-output.mjs";
import { societyDelivery } from "./society-role.mjs";
import { requireActor } from "./society-state.mjs";
import {
  personalContribution,
  presentedContributions,
} from "./contributors.mjs";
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
import { builtInLandmark } from "./astral-npcs.mjs";
import { builtInSign } from "./astral-navigation.mjs";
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

/** @param {any} view @param {any} output @returns {ExperienceEntry[]} */
function workExperiences(view, output) {
  // A short observation proves the displayed name only. Never enrich it from
  // the full snapshot or suppress a later detailed observation.
  const brief = !output.entities;
  const names = new Map(
    output.seen?.works?.map((/** @type {any} */ w) => [w.id, w.name]),
  );
  return (view.entities ?? [])
    .filter(
      (/** @type {any} */ entry) =>
        entry.kind === "created-item" && (!brief || names.has(entry.id)),
    )
    .slice(0, observationLimit)
    .flatMap((/** @type {any} */ entry) => {
      const source = societyFact(entry.source);
      const label = visibleText(brief ? names.get(entry.id) : entry.label, 80);
      if (!source || source.entityId !== entry.id || !label) return [];
      const placeLabel = visibleText((output.here ?? output.place).label, 100);
      const description = visibleText(
        brief ? undefined : entry.description,
        240,
      );
      const creatorAvatarId = visibleText(
        brief ? undefined : entry.creatorAvatarId,
        100,
      );
      const stage = visibleText(brief ? undefined : entry.state.stage, 60);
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
          key: [
            brief ? "object-brief" : "object",
            view.place.id,
            entry.id,
            entry.version,
            source.seq,
          ],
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

/** @param {any} output @param {any} evidence @returns {ExperienceEntry[]} */
function observationExperiences(output, evidence) {
  // The compact output omits entities and may include only part of the map.
  // Use the snapshot to identify delivered labels, never to complete a view.
  const { observationId } = evidence;
  const place = output.here ?? output.place;
  const placeLabel = !evidence.place.visited && visibleText(place.label, 100);
  const where = placeLabel || place.id;
  const base = {
    observationId,
    placeId: place.id,
    ...(placeLabel && { placeLabel }),
  };
  const seen = output.seen ?? output.astral;
  const entries = /** @type {ExperienceEntry[]} */ ([]);
  const landmarks = new Set();
  for (const { id, label } of evidence.astral?.landmarks ?? []) {
    if (
      output.seen &&
      !output.seen.landmarks.includes(id + ":" + label) &&
      !output.map?.anchors.some(
        (/** @type {any} */ a) => a.id === id && a.label === label,
      )
    )
      continue;
    if (builtInLandmark(id, label)) landmarks.add(label);
  }
  for (const { label, name } of evidence.astral?.signs ?? []) {
    if (
      output.seen &&
      !output.seen.landmarks.includes(name ? label + "「" + name + "」" : label)
    )
      continue;
    landmarks.add(builtInSign(label) ? label : "招牌");
  }
  const npcs = (seen?.npcs ?? []).map((/** @type {any} */ npc) =>
    npc.appearance ? "街坊" : npc.label + "（" + npc.state + "）",
  );
  const sights = [...npcs, ...landmarks].sort();
  if (sights.length) {
    const recorded = sights.slice(0, observationLimit);
    entries.push({
      key: ["sights", place.id, recorded],
      body: `我在${where}看见了${recorded.join("、")}。${recorded.length < sights.length ? "本次只记录了其中一部分。" : ""}`,
      payload: { ...base, sights: recorded },
    });
  }
  // News is a report, even when the reader also has the original action
  // receipt. Retain the actual event number, never the pagination cursor.
  /** @param {string} via @param {any[]} [news] */
  function reports(via, news = []) {
    for (const { eventSeq, text, heardFrom } of news) {
      entries.push({
        key: ["report", place.id, eventSeq, via, heardFrom],
        body: `在${where}从${via}得知：${text}`,
        payload: { ...base, eventSeq, via, ...(heardFrom && { heardFrom }) },
      });
    }
  }
  reports(
    "茶摊黑板",
    seen?.teaNews ??
      output.astral?.diy?.surfaces.find(
        (/** @type {any} */ s) => s.news?.length,
      )?.news,
  );
  for (const npc of output.npcs ?? output.astral?.npcs ?? [])
    reports(npc.appearance ? "街坊" : npc.label, npc.news);
  // Keep a distinct dedupe key for the full entity list. A prior brief must
  // neither suppress this evidence nor be rewritten after the fact.
  const objects = (output.entities ?? [])
    .filter((/** @type {any} */ e) => e.kind !== "npc")
    .slice(0, observationLimit)
    .map((/** @type {any} */ entity) => {
      const label =
        entity.kind !== "created-item" &&
        !evidence.place.visited &&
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
  const facts = (output.facts ?? [])
    .slice(0, observationLimit)
    .map((/** @type {any} */ event) => ({
      seq: event.seq,
      type: event.type,
      atMs: event.atMs,
    }));
  const activities = (output.creation?.scenes?.activities ?? [])
    .slice(0, observationLimit)
    .flatMap((/** @type {any} */ activity) => {
      const label = visibleText(activity.label, 80);
      return label ? [{ id: activity.id, packId: activity.packId, label }] : [];
    });
  const available = activities
    .map((/** @type {{label:string}} */ activity) => activity.label)
    .join("、");

  if (objects.length || activities.length || facts.length || !entries.length) {
    const names = objects
      .map((/** @type {any} */ e) =>
        [
          e.label,
          e.id,
          e.cropId,
          e.stage,
          typeof e.moist === "boolean" ? (e.moist ? "湿润" : "干燥") : null,
        ]
          .filter(Boolean)
          .join(" "),
      )
      .join("、");
    entries.push({
      key: [
        "observation",
        place.id,
        objects.map((/** @type {any} */ o) => JSON.stringify(o)).sort(),
        facts.map((/** @type {any} */ f) => f.seq).sort(),
        activities.map((/** @type {any} */ a) => JSON.stringify(a)).sort(),
      ],
      body: `在世界地点 ${where} ${names ? "看见：" + names : "观察了周围"}。${available ? " 此地定义的活动：" + available + "。" : ""}`,
      payload: {
        ...base,
        objects,
        facts,
        ...(activities.length && { activities }),
      },
    });
  }
  return entries;
}

/** @param {any} view */
function actionExperience(view) {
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
    body: `在模拟世界的社区中${fact.relation === "participant" ? "确认自己参与的事实" : "看到公共事实"}：${fact.type}。`,
    payload: { societyFact: fact, eventSeq: fact.seq },
  };
}

// The page tells us what was seen. Use the snapshot only to bind the
// source, not to add unseen neighbors, room details or later stages.
/** @param {any} runtime @param {any} ctx @param {any} view @param {any} page @param {()=>boolean} current */
export function offerItemPage(runtime, ctx, view, page, current) {
  const entities = page.society.items.flatMap((/** @type {any} */ row) => {
    if (!row.work || row.placeId !== view.place.id) return [];
    const source = view.entities.find(
      (/** @type {any} */ e) =>
        e.kind === "created-item" &&
        e.id === row.id &&
        e.version === row.version,
    )?.source;
    return [
      {
        id: row.id,
        version: row.version,
        source,
        kind: "created-item",
        label: row.work.name,
        description: row.work.description,
        creatorAvatarId: row.work.creatorAvatarId,
        state: {},
      },
    ];
  });
  return stageExperiences(
    runtime,
    ctx,
    "gaia_observe",
    page,
    current,
    [],
    workExperiences({ ...view, entities }, { ...page, entities }),
    view,
  );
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

/** @param {any} runtime @param {any} ctx @param {string} tool @param {any} projection @param {(exhibitions?:any[])=>boolean} current @param {any} [output] @param {{current:()=>boolean,part?:number,chunk?:number}} [gameQuery] */
export function offerWorldExperience(
  runtime,
  ctx,
  tool,
  projection,
  current,
  output = projection,
  gameQuery,
) {
  const socialAction =
    ["society", "creation", "creation-scene", "subworld"].includes(
      projection.domain,
    ) && projection.eventSeq !== undefined;
  const facts =
    tool === "gaia_observe"
      ? societyFacts(output.society?.history)
      : socialAction
        ? societyFacts([projection.societyFact])
        : [];
  // A society receipt and a later history read name the exact same fact.
  // Do not create a second generic receipt root for that event.
  const entries =
    tool === "gaia_observe"
      ? [
          ...observationExperiences(output, projection),
          ...workExperiences(projection, output),
        ]
      : socialAction
        ? []
        : [actionExperience(projection)];
  return stageExperiences(
    runtime,
    ctx,
    tool,
    output,
    current,
    facts,
    entries,
    projection,
    gameQuery,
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
    payload: {
      worldId,
      propertyGift: ref,
      ...personalContribution(runtime, ctx.agentId, worldId, {
        propertyGift: ref,
      })?.attribution,
    },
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

/** @param {any} runtime @param {any} ctx @param {string} tool @param {string} worldId
 * @param {number|undefined} logicalMs @param {ExperienceEntry} entry @param {unknown} observedAvatarId @param {number} now */
function appendExperience(
  runtime,
  ctx,
  tool,
  worldId,
  logicalMs,
  entry,
  observedAvatarId,
  now,
) {
  const memory = runtime.memory.bind(ctx.agentId);
  const connectionId = runtime.agent(ctx.agentId).connectionId;
  const source = societyFact(entry.payload.societyFact);
  const link =
    source &&
    personalContribution(runtime, ctx.agentId, worldId, entry.payload);
  memory.append({
    dedupe: experienceDedupe(memory, worldId, entry, observedAvatarId),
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
      ...link?.attribution,
      ...((entry.payload.societyFact || entry.payload.objectSource) &&
      typeof observedAvatarId === "string"
        ? { observedAvatarId }
        : {}),
    },
  });
}

// Resolve only facts stated on the delivered page. A pointer or a clipped
// result never stands in for the resident seeing the underlying work.
/** @param {any} value */
export function presentedSources(value) {
  if (!value) return;
  const targets = [];
  for (const row of value.follows ?? [value])
    if (row.followResult && row.target) targets.push(row.target);
  for (const row of value.society?.commissions ??
    (value.commission ? [value.commission] : []))
    if (row.status === "fulfilled") targets.push(row.id);
  for (const row of value.society?.exhibitions ?? [])
    if (row.phase === "open" || row.phase === "ended") targets.push(row.id);
  const work =
    value.groupWork ??
    (value.action === "group.edit" && value.latest?.content
      ? value.latest
      : undefined);
  if (targets.length || work) return { targets, work };
}

/** @param {any} runtime @param {any} ctx @param {string} tool @param {string} worldId @param {any} value */
export function recordPresentedResults(runtime, ctx, tool, worldId, value) {
  const sources = presentedSources(value);
  if (!sources) return;
  const { targets, work } = sources;
  const world = runtime.gaia.boundWorld(ctx.agentId);
  if (!world || world.clockState().worldId !== worldId) return;
  const { avatar } = requireActor(world.db, ctx.agentId);
  for (const fact of presentedContributions(
    world,
    ctx.agentId,
    targets,
    work,
  )) {
    appendExperience(
      runtime,
      ctx,
      tool,
      worldId,
      fact.atMs,
      societyExperience(fact),
      avatar,
      runtime.now(),
    );
  }
}

/** @param {any} runtime @param {any} ctx @param {string} tool @param {any} projection @param {(exhibitions?:any[])=>boolean} current
 * @param {SocietyFact[]} facts @param {ExperienceEntry[]} entries
 * @param {{worldId:string,logicalMs?:number,avatar?:{id:string},place?:{id:string},astral?:ReturnType<typeof import("./observe-compact.mjs").localAstralView>}} [scope]
 * @param {{current:()=>boolean,part?:number,chunk?:number}} [gameQuery]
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
  gameQuery,
) {
  const { worldId, logicalMs } = scope;
  const expected = structuredClone(projection);
  const history = facts.map((fact) => {
    const entry = societyExperience(fact);
    if (fact.type === "society.game.solved" && fact.relation === "participant")
      entry.body = "我在展厅解开了全部谜题，寻宝通关了。";
    if (
      fact.type === "society.item.used" &&
      projection.action === "item.use" &&
      projection.feedback
    )
      entry.body = projection.feedback;
    return entry;
  });
  const sources = new Map(facts.map((fact) => [fact.seq, fact]));
  for (const fact of societyFacts(
    entries.map(({ payload }) => payload.objectSource),
  )) {
    sources.set(fact.seq, fact);
  }
  const sourceFacts = [...sources.values()];
  const authorized = (
    /** @type {any[]|undefined} */ exhibitions = undefined,
  ) => {
    try {
      runtime.assertActive(ctx);
      return (
        current(exhibitions) &&
        sourceFacts.every((fact) =>
          currentSocietyFact(runtime, ctx.agentId, worldId, fact, ctx),
        )
      );
    } catch {
      return false;
    }
  };
  const variants = [
    {
      value: projection,
      expected,
      current: authorized,
      recordResults:
        presentedSources(expected) &&
        ((/** @type {any} */ shown) =>
          recordPresentedResults(runtime, ctx, tool, worldId, shown)),
      commit(
        gameDelivered = false,
        /** @type {any[]|undefined} */ exhibitions = undefined,
        presented = expected,
      ) {
        if (!authorized(exhibitions)) return false;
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
          recordPresentedResults(runtime, ctx, tool, worldId, presented);
          // A replay without a live game is still a valid receipt, but not a
          // fresh experience. Solved facts are independent of the current run.
          const actions =
            expected.action === "game.play" &&
            expected.status === "succeeded" &&
            !gameDelivered
              ? []
              : entries;
          for (const entry of [...actions, ...history]) {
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
            appendExperience(
              runtime,
              ctx,
              tool,
              worldId,
              logicalMs,
              entry,
              observedAvatarId,
              now,
            );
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
  ];
  runtime.stageToolOutput(ctx, projection, [
    ...societyDelivery(runtime, ctx, variants[0], gameQuery),
    // Preserve action feedback and its deduplication. No game content is
    // acknowledged when the receipt only points to a separate read.
    ...((tool === "gaia_act" || tool === "gaia_action_status") &&
    expected.requestId &&
    expected.status
      ? [
          {
            overflowOnly: true,
            current: authorized,
            commit: () => variants[0].commit(false, undefined, null),
            render: () => receiptPage(expected),
          },
        ]
      : []),
    { value: { status: "withheld" } },
  ]);
  return projection;
}
