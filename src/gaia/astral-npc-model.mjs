// @ts-check
import { DAY } from "./ecology-cultivated.mjs";

/** @typedef {import("../core/runtime.mjs").Runtime} Runtime */
/** @typedef {import("./kernel.mjs").WorldKernel} World */
/** @typedef {{role:"system"|"user",content:string}} Message */

const flash = "deepseek-v4.1-flash";
const independentTurns = new WeakSet();
const dailyTurns = 24;

/** @param {Runtime} runtime */
export function resolveNpcModel(runtime) {
  const { gaia, agents, backends } =
    /** @type {import("zod").infer<typeof import("../core/config.mjs").configSchema>} */ (
      runtime.config
    );
  const selected = gaia.npcModel;
  if (selected === "off") return;
  /** @param {string} id */
  const ready = (id) =>
    ["ready", "unchecked"].includes(runtime.backendConnections.state(id).state);
  if (selected && selected !== "auto") {
    const backend = backends.find(({ id }) => id === selected.backendId);
    if (
      backend &&
      !backend.functionalAgentOnly &&
      ready(backend.id) &&
      (backend.type === "openai" ||
        (backend.type === "dsh" && backend.preset === "qq-unified"))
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
      b.preset === "qq-unified" &&
      !b.functionalAgentOnly &&
      agents.some(({ backendId }) => backendId === b.id) &&
      ready(b.id),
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

/** @param {Runtime} runtime @param {World} world
 * @param {NonNullable<ReturnType<typeof resolveNpcModel>>} choice
 * @param {number} id @param {Message[]} messages @param {()=>boolean} admitted */
export async function requestNpcText(
  runtime,
  world,
  choice,
  id,
  messages,
  admitted,
) {
  if (!admitted()) return;
  const signal = AbortSignal.timeout("sponsor" in choice ? 6000 : 25_000);
  /** @param {any} backend @param {string} model */
  const completions = async (backend, model) => {
    const { choices, model: routedModel } = await backend.request(
      "/chat/completions",
      {
        signal,
        body: { model, max_tokens: 96, messages },
      },
    );
    if ("sponsor" in choice || routedModel === model)
      return choices[0]?.message?.content;
  };
  if ("sponsor" in choice) {
    const backend = runtime.backendConnections.adapter(choice.sponsor);
    if (
      backend.config?.type !== "openai" ||
      !backend.config.model ||
      runtime.subject.reserveWorldModel(choice.sponsor) === null
    )
      return;
    return completions(backend, backend.config.model);
  }
  if (independentTurns.has(world)) return;
  const now = runtime.now();
  world.db
    .prepare("DELETE FROM astral_npc_model_budget WHERE at_ms<=?")
    .run(now - DAY);
  const reserved = world.db
    .prepare(
      `
    INSERT OR IGNORE INTO astral_npc_model_budget(turn_id,at_ms)
    SELECT ?,? WHERE (SELECT count(*) FROM astral_npc_model_budget) < ?
  `,
    )
    .run(id, now, dailyTurns);
  if (!reserved.changes) return;
  independentTurns.add(world);
  const { backend: config, model, provider, automatic } = choice;
  /** @type {any} */
  let backend;
  try {
    backend = runtime.backendConnections.npcAdapter(config);
    if (config.type === "openai") return await completions(backend, model);
    const catalog = await backend.models(signal);
    const candidates = catalog.groups.filter(
      (/** @type {any} */ group) =>
        (!catalog.routableProviders ||
          catalog.routableProviders.includes(group.id)) &&
        group.models.some((/** @type {any} */ item) => item.id === model),
    );
    const selected =
      candidates.find((/** @type {any} */ group) => group.id === provider) ??
      (automatic || !provider
        ? (candidates.find(
            (/** @type {any} */ group) =>
              group.id === catalog.default?.provider,
          ) ?? candidates[0])
        : undefined);
    if (!selected || !admitted()) return;
    const reply = await backend.run({
      npcText: true,
      modelSelection: { provider: selected.id, model, effort: "" },
      instructions: messages[0].content,
      prompt: messages[1].content,
      tools: [],
      callTool: () => {
        throw Error("TOOL_DISABLED");
      },
      saveSession: () => {},
      signal,
      beforeInputSubmitted: async () => {
        if (!admitted()) throw Error("GAIA_TARGET_UNAVAILABLE");
      },
    });
    if (
      reply.model === model &&
      reply.provider === selected.id &&
      reply.tools.length === 0
    )
      return reply.text;
  } finally {
    try {
      await backend?.close?.();
    } finally {
      independentTurns.delete(world);
    }
  }
}
