// @ts-check
import { createHash } from "node:crypto";
import { DAY } from "./ecology-cultivated.mjs";
import { supportsIndependentNpc } from "./astral-npc-model-policy.mjs";

/** @typedef {import("../core/runtime.mjs").Runtime} Runtime */
/** @typedef {import("./kernel.mjs").WorldKernel} World */
/** @typedef {{role:"system"|"user",content:string}} Message */

const flash = "deepseek-v4.1-flash";
const independentTurns = new WeakSet();
const dailyTurns = 24;

/** @param {Runtime} runtime @param {string} id */
const backendReady = (runtime, id) =>
  ["ready", "unchecked"].includes(runtime.backendConnections.state(id).state);

/** @param {Runtime} runtime */
export function resolveNpcModel(runtime) {
  const { gaia, agents, backends } =
    /** @type {import("zod").infer<typeof import("../core/config.mjs").configSchema>} */ (
      runtime.config
    );
  const selected = gaia.npcModel;
  if (selected === "off") return;
  if (selected && selected !== "auto") {
    const backend = backends.find(({ id }) => id === selected.backendId);
    if (
      backend &&
      supportsIndependentNpc(backend) &&
      backendReady(runtime, backend.id)
    )
      return {
        backend,
        model: selected.model,
        provider: selected.provider ?? backend.provider,
      };
    return;
  }
  if (gaia.npcModelRole) {
    const sponsor = agents.find(({ id }) => id === gaia.npcModelRole);
    return sponsor && { sponsor };
  }
  const backend = backends.find(
    (b) =>
      b.type === "dsh" &&
      supportsIndependentNpc(b) &&
      agents.some(({ backendId }) => backendId === b.id) &&
      backendReady(runtime, b.id),
  );
  return (
    backend && {
      backend,
      model: flash,
      provider: backend.provider,
      automatic: true,
    }
  );
}

/** @param {any} backend @param {string} model @param {string} provider @param {boolean|undefined} automatic @param {AbortSignal} signal */
async function dshRoute(backend, model, provider, automatic, signal) {
  const catalog = await backend.models(signal);
  const candidates = catalog.groups.filter(
    (/** @type {any} */ group) =>
      (!catalog.routableProviders ||
        catalog.routableProviders.includes(group.id)) &&
      group.models.some((/** @type {any} */ item) => item.id === model),
  );
  return (
    candidates.find((/** @type {any} */ group) => group.id === provider) ??
    (automatic || !provider
      ? (candidates.find(
          (/** @type {any} */ group) => group.id === catalog.default?.provider,
        ) ?? candidates[0])
      : undefined)
  );
}

/** @param {Runtime} runtime @param {World} world
 * @param {NonNullable<ReturnType<typeof resolveNpcModel>>} choice
 * @param {number} id @param {Message[]} messages @param {()=>boolean} admitted
 * @param {{npcId:string,owner:string|null,agentId:string|null,generation:unknown,revision?:number}} [visitor] */
export async function requestNpcText(
  runtime,
  world,
  choice,
  id,
  messages,
  admitted,
  visitor,
) {
  if (!admitted()) return;
  const signal = AbortSignal.timeout("sponsor" in choice ? 6000 : 25_000);
  /** @param {any} backend @param {string} model @param {()=>void} [onInputDispatch] */
  const completions = async (backend, model, onInputDispatch) => {
    const { choices, model: routedModel } = await backend.request(
      "/chat/completions",
      {
        signal,
        body: { model, max_tokens: 96, messages },
        ...(onInputDispatch && { onInputDispatch }),
      },
    );
    if ("sponsor" in choice || routedModel === model)
      return choices[0]?.message?.content;
  };
  if ("sponsor" in choice) {
    const backend = runtime.backendConnections.adapter(choice.sponsor);
    if (backend.config?.type !== "openai" || !backend.config.model) return;
    return completions(backend, backend.config.model);
  }
  if (independentTurns.has(world)) return;
  const { backend: config, model, provider, automatic } = choice;
  const eligible = () => admitted() && backendReady(runtime, config.id);
  const now = runtime.now();
  const db = world.db;
  const occupied = db.prepare(`
    SELECT count(*) >= ? OR COALESCE(max(turn_id=?),0) AS blocked
    FROM astral_npc_model_budget WHERE at_ms>?
  `);
  if (!eligible() || occupied.get(dailyTurns, id, now - DAY)?.blocked) return;
  // Both adapters call this synchronously at the transport boundary. Until
  // then catalog, session, and permission failures leave the quota untouched.
  let dispatched = false;
  const onInputDispatch = () => {
    if (!eligible()) throw Error("GAIA_TARGET_UNAVAILABLE");
    const at = runtime.now();
    db.prepare("DELETE FROM astral_npc_model_budget WHERE at_ms<=?").run(
      at - DAY,
    );
    const reserved = db
      .prepare(
        `
      INSERT OR IGNORE INTO astral_npc_model_budget(turn_id,at_ms)
      SELECT ?,? WHERE (SELECT count(*) FROM astral_npc_model_budget) < ?
    `,
      )
      .run(id, at, dailyTurns);
    if (!reserved.changes) throw Error("GAIA_TARGET_UNAVAILABLE");
    dispatched = true;
  };
  independentTurns.add(world);
  /** @type {any} */
  let backend;
  try {
    // Automatic selection can find Flash on a different provider. The CLI
    // must start on its configured route to read that catalog first.
    const acp = config.type === "opencode2" || config.type === "claude";
    backend = runtime.backendConnections.npcAdapter(
      config.type === "openai"
        ? { ...config, model }
        : acp || (config.dshMode === "cli" && !automatic)
          ? { ...config, model, provider, effort: "" }
          : config,
    );
    if (config.type === "openai") {
      const models = await backend.models(signal);
      if (
        !models.some((/** @type {{id:string}} */ item) => item.id === model) ||
        !eligible()
      )
        return;
      const reply = await completions(backend, model, onInputDispatch);
      return eligible() ? reply : undefined;
    }
    // The CLI validates the exact model in session/new before dispatch. A
    // second catalog process would consume much of the NPC deadline.
    const selected = acp
      ? { id: provider }
      : await dshRoute(backend, model, provider, automatic, signal);
    if (!selected || !eligible()) return;
    // A slot belongs to one relationship. Its proof is consumed before
    // following the session, so a crash can never replay an uncertain turn.
    const owner = visitor?.owner;
    const scope = createHash("sha256")
      .update(
        JSON.stringify([
          db.prepare("SELECT id FROM world").get()?.id,
          visitor,
          config.id,
          ...(acp
            ? [config.type, config.command, "managed-acp-v1"]
            : config.dshMode === "cli"
              ? ["dsh-acp-npc-v1", config.command]
              : []),
          config.baseUrl,
          config.recovery?.dshInstance,
          selected.id,
          model,
          messages[0].content,
        ]),
      )
      .digest("hex");
    const saved =
      owner &&
      db
        .prepare(
          "DELETE FROM astral_npc_sessions WHERE npc_id=? AND owner=? RETURNING scope,id,proof",
        )
        .get(visitor.npcId, owner);
    const previous =
      saved &&
      saved.scope === scope &&
      typeof saved.id === "string" &&
      typeof saved.proof === "string"
        ? { id: saved.id, proof: saved.proof }
        : undefined;
    /** @param {import("../backends/dsh-npc-session.mjs").NpcSession} [prior] */
    const run = (prior) =>
      backend.run({
        npcText: true,
        npcContinuity: owner ? { scope, previous: prior } : undefined,
        modelSelection: { provider: selected.id, model, effort: "" },
        instructions: messages[0].content,
        prompt: messages[1].content,
        tools: [],
        callTool: () => {
          throw Error("TOOL_DISABLED");
        },
        saveSession: () => {},
        signal,
        onInputDispatch,
      });
    let reply;
    try {
      reply = await run(previous);
    } catch (error) {
      if (
        !previous ||
        dispatched ||
        !backend.isSessionUnavailable(error) ||
        signal.aborted ||
        !eligible()
      )
        throw error;
      reply = await run();
    }
    if (
      reply.model === model &&
      reply.provider === selected.id &&
      reply.tools.length === 0 &&
      eligible() &&
      !signal.aborted
    ) {
      if (owner && dispatched && reply.npcSession)
        db.prepare(
          "INSERT INTO astral_npc_sessions(npc_id,owner,scope,id,proof) VALUES(?,?,?,?,?)",
        ).run(
          visitor.npcId,
          owner,
          scope,
          reply.npcSession.id,
          reply.npcSession.proof,
        );
      return reply.text;
    }
  } finally {
    try {
      await backend?.close?.();
    } finally {
      independentTurns.delete(world);
    }
  }
}
