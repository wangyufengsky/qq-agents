// @ts-check
import {
  currentGardenCareFact,
  currentSocietyFact,
  gardenCareFact,
  societyFact,
} from "../memory/world-experience.mjs";
import { recordWorldIntentionFeedback } from "../memory/world-intentions.mjs";
import { createHash } from "node:crypto";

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

/** Only retain fields with an established personal-history policy. Provider
 * objects, transport tokens, unfiltered event payloads and future pack fields
 * must not become searchable here by virtue of being present in a tool result.
 * @param {string} tool @param {any} view
 */
function experience(tool, view) {
  if (tool === "gaia_observe") {
    const objects = view.entities.map((/** @type {any} */ entity) => {
      const result = {
        id: entity.id,
        kind: entity.kind,
        version: entity.version,
      };
      if (entity.kind !== "plant" && entity.kind !== "garden-plant")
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
    const facts = view.facts.map((/** @type {any} */ event) => ({
      seq: event.seq,
      type: event.type,
      atMs: event.atMs,
    }));
    return {
      key: ["observation", view.observationId],
      body: `在世界地点 ${view.place.id} 看见：${objects.map((/** @type {any} */ e) => [e.id, e.cropId, e.stage, typeof e.moist === "boolean" ? (e.moist ? "湿润" : "干燥") : null].filter(Boolean).join(" ")).join("、") || "没有可见物件"}。`,
      payload: {
        observationId: view.observationId,
        placeId: view.place.id,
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

/** @typedef {import("../memory/world-experience.mjs").SocietyFact} SocietyFact */

/** @param {unknown} value @returns {SocietyFact[]} */
function societyFacts(value) {
  return Array.isArray(value)
    ? value.flatMap((row) => {
        const fact = societyFact(row);
        return fact ? [fact] : [];
      })
    : [];
}

/** @param {SocietyFact} fact */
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

/** @param {any} runtime @param {any} ctx @param {string} tool @param {any} projection @param {()=>boolean} current */
export function offerWorldExperience(runtime, ctx, tool, projection, current) {
  const socialAction =
    ["society", "creation", "creation-scene", "subworld"].includes(
      projection.domain,
    ) && projection.eventSeq !== undefined;
  const facts =
    tool === "gaia_observe"
      ? societyFacts(projection.society?.history)
      : socialAction
        ? societyFacts([projection.societyFact])
        : [];
  // A society receipt and a later history read name the exact same fact.
  // Do not create a second generic receipt root for that event.
  return stageExperiences(
    runtime,
    ctx,
    tool,
    projection,
    current,
    facts,
    socialAction ? [] : [experience(tool, projection)],
  );
}

/** @param {any} runtime @param {any} ctx @param {any} receipt @param {()=>boolean} current */
export function offerGardenCareExperience(runtime, ctx, receipt, current) {
  if (!receipt.careFactId) return receipt;
  const world = runtime.gaia.boundWorld(ctx.agentId);
  if (!world) {
    const { careFactId: _source, ...legacyReceipt } = receipt;
    return legacyReceipt;
  }
  const { id: worldId } = world.db.prepare("SELECT id FROM world").get();
  const fact = gardenCareFact(runtime, ctx.agentId, receipt.careFactId);
  if (!fact) return receipt;
  return stageExperiences(
    runtime,
    ctx,
    "garden_act",
    receipt,
    () =>
      runtime.gaia.boundWorld(ctx.agentId) === world &&
      current() &&
      currentGardenCareFact(runtime, ctx.agentId, fact),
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

/** @param {any} runtime @param {any} ctx @param {string} tool @param {any} projection @param {()=>boolean} current
 * @param {SocietyFact[]} facts @param {{key:unknown[],body:string,payload:Record<string,unknown>}[]} entries
 * @param {{worldId:string,logicalMs?:number}} [scope]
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
  const authorized = () => {
    try {
      runtime.assertActive(ctx);
      return (
        current() &&
        facts.every((fact) =>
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
        const now = runtime.now();
        const observedAvatarId = facts.some(
          ({ relation }) => relation === "public",
        )
          ? runtime.gaia
              .boundWorld(ctx.agentId)
              ?.db.prepare("SELECT entity_id FROM avatars WHERE agent_id=?")
              .get(ctx.agentId)?.entity_id
          : undefined;
        memory.store.transaction(() => {
          const connectionId = runtime.agent(ctx.agentId).connectionId;
          for (const entry of [...entries, ...history]) {
            const digest = createHash("sha256")
              .update(JSON.stringify([worldId, ...entry.key]))
              .digest("hex");
            memory.append({
              dedupe: "gaia-experience:" + digest,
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
                ...(entry.payload.societyFact &&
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
