// @ts-check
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
      if (entity.kind !== "plant") return result;
      return {
        ...result,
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
      body: `在世界地点 ${view.place.id} 看见：${objects.map((/** @type {any} */ e) => [e.id, e.stage, typeof e.moist === "boolean" ? (e.moist ? "湿润" : "干燥") : null].filter(Boolean).join(" ")).join("、") || "没有可见物件"}。`,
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

/** @param {any} runtime @param {any} ctx @param {string} tool @param {any} projection @param {()=>boolean} current */
export function offerWorldExperience(runtime, ctx, tool, projection, current) {
  const expected = structuredClone(projection);
  runtime.stageToolOutput(ctx, projection, [
    {
      value: projection,
      expected,
      current,
      commit() {
        if (!current()) return false;
        const entry = experience(tool, expected);
        const digest = createHash("sha256")
          .update(JSON.stringify([expected.worldId, ...entry.key]))
          .digest("hex");
        // The memory event is itself the durable confirmation. No second table
        // or cross-database write must succeed to turn a receipt into history.
        const memory = runtime.memory.bind(ctx.agentId);
        const now = runtime.now();
        memory.store.transaction(() => {
          memory.append({
            dedupe: "gaia-experience:" + digest,
            kind: "gaia.experience",
            direction: "internal",
            origin: "gaia",
            status: "observed",
            conversation: "@gaia",
            connectionId: runtime.agent(ctx.agentId).connectionId,
            observedAt: new Date(now).toISOString(),
            body: entry.body,
            payload: {
              worldId: expected.worldId,
              logicalMs: expected.logicalMs,
              tool,
              ...(typeof ctx.turnId === "string" && { turnId: ctx.turnId }),
              ...entry.payload,
            },
          });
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
