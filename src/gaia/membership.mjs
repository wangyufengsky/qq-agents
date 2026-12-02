// @ts-check
import { residentLifeMode } from "./life-policy.mjs";
import { z } from "zod";
import { GAIA_TOOLS, GAIA_INTENTION } from "../tools/names.mjs";

const selection = z.strictObject({
  id: z.string().min(1).max(64),
  access: z.enum(["leave", "observe", "act"]).optional(),
  life: z.boolean().optional(),
  budget: z.number().int().min(1).max(96).optional(),
});
const change = z.strictObject({
  revision: z.string().min(1),
  enabled: z.boolean(),
  residents: z.array(selection).max(64),
});

/** @typedef {import("zod").infer<typeof import("../core/config.mjs").configSchema>} Config */
/** @typedef {import("../core/runtime.mjs").Runtime & {config:Config, configStore:{revision:string}}} Runtime */

/** @param {Config["gaia"]} policy @param {Config["agents"][number]} agent */
function accessFor(policy, agent) {
  if (!policy.avatarRoles.includes(agent.id)) return "leave";
  if (GAIA_TOOLS.every((tool) => agent.tools.includes(tool))) return "act";
  if (agent.tools.includes("gaia_observe") && !agent.tools.includes("gaia_act"))
    return "observe";
  return "custom";
}

// Legacy installations opted in through both the global Life switch and their existing subject.
/** @param {Config["gaia"]} policy @param {Config["agents"][number]} agent */
function selectedLife(policy, agent) {
  const mode = residentLifeMode(policy, agent.id);
  return (
    mode === "world" ||
    (mode === "subject" &&
      (agent.subject.enabled || agent.behavior.proactive.enabled) &&
      agent.tools.includes("gaia_observe"))
  );
}

/** @param {Runtime} runtime */
export function worldMembership(runtime) {
  /** @type {Config} */
  const { gaia, agents } = runtime.config;
  const clock = runtime.gaia.hostState();
  const fault = runtime.faults.get("gaia") ?? null;
  return {
    enabled: gaia.enabled,
    clock,
    revision: runtime.configStore.revision,
    fault,
    residents: agents.map((agent) => {
      const life = selectedLife(gaia, agent);
      const budget = runtime.subject.checkStatus(agent, life);
      const bound = Boolean(runtime.gaia.boundWorld(agent.id));
      let state = budget.state;
      if (!gaia.enabled) state = "world-off";
      else if (fault || !clock) state = "world-unavailable";
      else if (clock.paused) state = "world-paused";
      else if (!bound) state = "resident-absent";
      else if (life && !runtime.subject.lifeAvailable(agent))
        state = "observation-disabled";
      else if (life && runtime.faults.has("gaia-life:" + agent.id))
        state = "world-unavailable";
      else if (runtime.maintenance.active) state = "maintenance";
      else if (life && ["due", "waiting"].includes(state)) {
        if (!runtime.gaiaLife.next(agent)) state = "waiting-event";
        else
          state = runtime.subject.lifeHasPriority(agent, undefined, {
            persistRhythm: false,
          })
            ? "event-ready"
            : "waiting-priority";
      }
      return {
        id: agent.id,
        name: agent.name,
        access: accessFor(gaia, agent),
        life,
        bound,
        budget: budget.limit,
        remaining: budget.remaining,
        state,
      };
    }),
  };
}

/** @param {Runtime} runtime @param {unknown} input */
export async function updateWorldMembership(runtime, input) {
  const { revision, enabled, residents } = change.parse(input);
  if (revision !== runtime.configStore.revision) throw Error("CONFIG_CONFLICT");
  /** @type {Config} */
  const next = structuredClone(runtime.config);
  const policy = next.gaia;
  const roles = new Set(policy.avatarRoles);
  // Preserve legacy residents' dependency on their ordinary subject, even when it is currently off.
  // A new opt-in while the global switch is off cannot resume dormant authorizations of other roles.
  const enableLife = residents.some((edit) => edit.life === true);
  /** @type {NonNullable<Config["gaia"]["lifeRoles"]>} */
  const lives = policy.lifeEnabled
    ? {
        ...(policy.lifeRoles ??
          Object.fromEntries(policy.avatarRoles.map((id) => [id, "subject"]))),
      }
    : enableLife
      ? {}
      : { ...policy.lifeRoles };
  let selectLife = false;
  const seen = new Set();
  for (const edit of residents) {
    const agent = next.agents.find((a) => a.id === edit.id);
    if (!agent || seen.has(edit.id)) throw Error("INVALID_REQUEST");
    seen.add(edit.id);
    if (edit.access === "leave") {
      roles.delete(agent.id);
      delete lives[agent.id];
    } else if (edit.access) {
      roles.add(agent.id);
      const chosen =
        edit.access === "observe"
          ? ["gaia_observe"]
          : [...GAIA_TOOLS, GAIA_INTENTION];
      agent.tools = [
        ...new Set([
          ...agent.tools.filter(
            (t) => !GAIA_TOOLS.includes(t) && t !== GAIA_INTENTION,
          ),
          ...chosen,
        ]),
      ];
    }
    if (edit.life !== undefined) {
      if (
        edit.life &&
        (!roles.has(agent.id) || !agent.tools.includes("gaia_observe"))
      )
        throw Error("INVALID_REQUEST");
      if (edit.life) lives[agent.id] = "world";
      else delete lives[agent.id];
    }
    if (edit.budget !== undefined) agent.subject.maxChecksPerDay = edit.budget;
    selectLife ||= edit.life !== undefined || edit.access !== undefined;
  }
  policy.enabled = enabled;
  policy.avatarRoles = [...roles];
  if (selectLife) {
    policy.lifeRoles = lives;
    policy.lifeEnabled =
      (policy.lifeEnabled || enableLife) && Object.keys(lives).length > 0;
  }
  const saved = await runtime.changeConfig(next, revision);
  return { ...saved, membership: worldMembership(runtime) };
}
